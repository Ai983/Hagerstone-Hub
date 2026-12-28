-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 95: work features
--   forward · star · pin · acknowledge · polls · scheduled · task · links ·
--   bot door · WhatsApp nudge · health
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept,
-- no realtime event and no call to an edge function leaves the database (pg_net
-- only sends after a commit). Safe on the live server.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_95_work_tests.sql
-- Every check prints "ok: …"; a failure stops with "TEST FAILED".

BEGIN;

-- The tests borrow real employees as actors: open the pilot lock for this
-- transaction only (the ROLLBACK at the end puts it back).
UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';

-- Nobody has to be a chat admin on the live system: lend one ordinary member that role.
INSERT INTO chat.user_roles (employee_id, role)
SELECT e.id, 'admin' FROM public.employees e
 WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
   AND NOT (chat._setting('auto_groups_exclude', '[]'::jsonb) ? e.id::text)
 ORDER BY e.created_at DESC LIMIT 1;

DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a','b','c'];
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'admin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.head', r.id::text, false), set_config('t.head_uid', r.auth_user_id::text, false);
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  -- members who have a phone number (the nudge needs one)
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
              AND length(regexp_replace(COALESCE(e.phone, ''), '\D', '', 'g')) >= 10
            ORDER BY e.created_at LIMIT 3 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 3 OR current_setting('t.head', true) IS NULL OR current_setting('t.sa', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need a superadmin, an admin and three members with a phone';
  END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;

-- back to the database owner (to look inside tables, move the clock, run the jobs)
CREATE FUNCTION pg_temp.root() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('role', 'postgres', true);
END $$;

CREATE FUNCTION pg_temp.expect(ok boolean, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'TEST FAILED: %', what; END IF;
  RAISE NOTICE 'ok: %', what;
END $$;

CREATE FUNCTION pg_temp.refused(q text, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE q;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'ok: %', what;
    RETURN;
  END;
  RAISE EXCEPTION 'TEST FAILED: % (it was allowed)', what;
END $$;

CREATE FUNCTION pg_temp.id(who text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || who)::uuid $$;
CREATE FUNCTION pg_temp.v(k text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || k)::uuid $$;
CREATE FUNCTION pg_temp.keep(k text, val uuid) RETURNS void LANGUAGE sql AS $$ SELECT set_config('t.' || k, val::text, false); $$;

CREATE FUNCTION pg_temp.say(who text, conv uuid, body text, mentions text[] DEFAULT NULL, everyone boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act(who);
  PERFORM chat.send_message(v_id, conv, 'text', body, NULL,
            (SELECT array_agg(pg_temp.id(m)) FROM unnest(mentions) m), everyone);
  RETURN v_id;
END $$;

-- Is this person due a WhatsApp nudge right now?
CREATE FUNCTION pg_temp.due(who text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE ok boolean;
BEGIN
  PERFORM pg_temp.root();
  SELECT EXISTS (SELECT 1 FROM chat._nudge_candidates() c WHERE c.employee_id = pg_temp.id(who)) INTO ok;
  RETURN ok;
END $$;

-- Make every message in a chat look this many minutes old.
CREATE FUNCTION pg_temp.age(conv uuid, mins int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.root();
  UPDATE chat.messages SET created_at = now() - make_interval(mins => mins) WHERE conversation_id = conv;
END $$;

-- Setup: a group G (head, a, b), a private chat a–c ------------------------------------------
SELECT pg_temp.act('head');
SELECT pg_temp.keep('g', chat.create_group('Test work group', ARRAY[pg_temp.id('a'), pg_temp.id('b')]));
SELECT pg_temp.act('a');
SELECT pg_temp.keep('dm', chat.start_dm(pg_temp.id('c')));
SELECT pg_temp.keep('m1', pg_temp.say('a', pg_temp.v('g'), 'Slab casting at 6 am tomorrow, see https://example.com/plan?id=7).'));

-- 1. Forward ---------------------------------------------------------------------------------
DO $$
DECLARE j jsonb; ids uuid[] := ARRAY[gen_random_uuid()]; v_file uuid := gen_random_uuid(); v_path text; v_fwd uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.forward_message(%L, ARRAY[%L]::uuid[], ARRAY[gen_random_uuid()])', pg_temp.v('m1'), pg_temp.v('dm')),
                          'a person outside the group cannot forward its message');
  PERFORM pg_temp.act('a');
  j := chat.forward_message(pg_temp.v('m1'), ARRAY[pg_temp.v('dm')], ids);
  PERFORM pg_temp.expect(jsonb_array_length(j) = 1 AND (j->0->>'forwarded')::boolean AND j->0->>'body' LIKE 'Slab casting%',
                         'a message is forwarded to another chat and marked as forwarded');
  j := chat.forward_message(pg_temp.v('m1'), ARRAY[pg_temp.v('dm')], ids);
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.messages WHERE conversation_id = pg_temp.v('dm') AND forwarded) = 1,
                         'a retry of the same forward does not post twice');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.forward_message(%L, ARRAY[%L]::uuid[], ARRAY[gen_random_uuid()])', ids[1], pg_temp.v('g')),
                          'a message cannot be forwarded into a chat you are not in');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.forward_message(%L, (SELECT array_agg(gen_random_uuid()) FROM generate_series(1,6)), (SELECT array_agg(gen_random_uuid()) FROM generate_series(1,6)))', pg_temp.v('m1')),
                          'forwarding to more than 5 chats at once is refused');

  -- a photo: the forwarded copy points at the same file
  v_path := pg_temp.v('g')::text || '/' || v_file::text || '/site.jpg';
  PERFORM chat.send_message(v_file, pg_temp.v('g'), 'image', NULL, NULL, NULL, false,
            jsonb_build_array(jsonb_build_object('path', v_path, 'name', 'site.jpg', 'mime', 'image/jpeg', 'size', 1000)));
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.expect(NOT chat.media_can_read(v_path), 'a photo in a group cannot be opened by someone outside it');
  PERFORM pg_temp.act('a');
  j := chat.forward_message(v_file, ARRAY[pg_temp.v('dm')], ARRAY[v_fwd]);
  PERFORM pg_temp.expect(j->0->'attachments'->0->>'path' = v_path, 'a forwarded photo keeps its file');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.expect(chat.media_can_read(v_path), 'the person it was forwarded to can open the photo');
  PERFORM pg_temp.act('sa');
  PERFORM pg_temp.expect(chat.media_can_read(v_path), 'a superadmin can open a group photo');
  PERFORM pg_temp.act('a');
  PERFORM chat.delete_message(v_fwd, true);
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.expect(NOT chat.media_can_read(v_path), 'after the forward is deleted for everyone, the photo is closed again');
END $$;

-- 2. Star ------------------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM pg_temp.act('b');
  PERFORM chat.star(pg_temp.v('m1'), true);
  PERFORM pg_temp.expect(chat.starred_ids() @> to_jsonb(pg_temp.v('m1')) AND jsonb_array_length(chat.starred_messages()) = 1,
                         'a starred message is in my starred list');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect(jsonb_array_length(chat.starred_ids()) = 0, 'my stars are mine only');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.star(%L, true)', pg_temp.v('m1')), 'a message I cannot see cannot be starred');
END $$;

-- 3. Pin -------------------------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_m uuid;
BEGIN
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.pin_message(%L, true)', pg_temp.v('m1')), 'an outsider cannot pin');
  PERFORM pg_temp.act('b');
  j := chat.pin_message(pg_temp.v('m1'), true);
  PERFORM pg_temp.expect(j->'pinned_message'->>'id' = pg_temp.v('m1')::text, 'a member pins a message; the chat shows it');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect(chat.get_conversation(pg_temp.v('g'))->'pinned_message'->>'id' = pg_temp.v('m1')::text, 'other members see the pinned message');
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.messages WHERE conversation_id = pg_temp.v('g') AND kind = 'system' AND meta->>'event' = 'message_pinned') = 1,
                         'pinning leaves one line in the chat');
  PERFORM pg_temp.act('b');
  j := chat.pin_message(pg_temp.v('m1'), false);
  PERFORM pg_temp.expect(j->'pinned_message' IS NULL OR j->>'pinned_message' IS NULL, 'unpinning removes it');

  v_m := pg_temp.say('a', pg_temp.v('g'), 'Temporary note');
  PERFORM chat.pin_message(v_m, true);
  PERFORM chat.delete_message(v_m, true);
  PERFORM pg_temp.expect(chat.get_conversation(pg_temp.v('g'))->>'pinned_message' IS NULL, 'a deleted message is no longer shown as pinned');
END $$;

-- 4. Acknowledge -----------------------------------------------------------------------------
DO $$
DECLARE j jsonb; s jsonb; v_r uuid := gen_random_uuid(); v_fake uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.refused(format('SELECT chat.request_ack(%L, true)', pg_temp.v('m1')), 'a member cannot ask for acknowledgement on someone else''s message');
  PERFORM pg_temp.refused(format('SELECT chat.ack_message(%L)', pg_temp.v('m1')), 'a message that did not ask for it cannot be acknowledged');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.request_ack(%L, true)', pg_temp.v('m1')), 'a member cannot ask for acknowledgement on their own message either');
  PERFORM pg_temp.act('head');
  j := chat.request_ack(pg_temp.v('m1'), true);
  PERFORM pg_temp.expect(j->'meta' ? 'ack' AND jsonb_array_length(j->'acks') = 0, 'a chat admin asks for acknowledgement');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.ack_message(%L)', pg_temp.v('m1')), 'the sender cannot acknowledge their own message');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.ack_message(%L)', pg_temp.v('m1')), 'an outsider cannot acknowledge');
  PERFORM pg_temp.refused(format('SELECT chat.ack_status(%L)', pg_temp.v('m1')), 'an outsider cannot see who acknowledged');
  PERFORM pg_temp.act('b');
  s := chat.ack_status(pg_temp.v('m1'));
  PERFORM pg_temp.expect(s->'pending' = jsonb_build_array(pg_temp.id('b')) AND jsonb_array_length(s->'acked') = 0 AND NOT (s->>'can_remind')::boolean,
                         'the status lists who has and who has not; a member cannot remind');
  PERFORM pg_temp.refused(format('SELECT chat.ack_remind(%L, gen_random_uuid())', pg_temp.v('m1')), 'a member cannot send the reminder');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.ack_remind(%L, gen_random_uuid())', pg_temp.v('m1')), 'the sender, an ordinary member, cannot send the reminder');
  PERFORM pg_temp.act('head');
  j := chat.ack_remind(pg_temp.v('m1'), v_r);
  PERFORM pg_temp.expect(j->'mentions' = jsonb_build_array(pg_temp.id('b')) AND j->'reply_to'->>'id' = pg_temp.v('m1')::text AND (j->'meta'->>'ack_reminder')::boolean,
                         'the reminder mentions only the people who have not acknowledged');
  PERFORM pg_temp.refused(format('SELECT chat.ack_remind(%L, gen_random_uuid())', pg_temp.v('m1')), 'a second reminder within 30 minutes is refused');
  PERFORM pg_temp.act('b');
  j := chat.ack_message(pg_temp.v('m1'));
  j := chat.ack_message(pg_temp.v('m1'));
  PERFORM pg_temp.expect(j->'acks' = jsonb_build_array(pg_temp.id('b')), 'a member acknowledges once, however often they tap');
  PERFORM pg_temp.root();
  UPDATE chat.messages SET meta = jsonb_set(meta, '{ack,reminded_at}', to_jsonb(now() - interval '2 hours')) WHERE id = pg_temp.v('m1');
  PERFORM pg_temp.act('head');
  PERFORM pg_temp.refused(format('SELECT chat.ack_remind(%L, gen_random_uuid())', pg_temp.v('m1')), 'no reminder when everyone has acknowledged');

  -- nobody can fake the marks the server sets
  PERFORM chat.send_message(v_fake, pg_temp.v('g'), 'text', 'fake marks', NULL, NULL, false, NULL, false,
            '{"ack": {"by": "x"}, "task": {"id": "x"}, "link": {"url": "https://evil.example", "title": "Hagerstone HR"}, "action": {"url": "https://evil.example"}, "scheduled": true}'::jsonb);
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect((SELECT meta FROM chat.messages WHERE id = v_fake) = '{}'::jsonb, 'a sender cannot fake an acknowledgement, task, link preview or bot button');
END $$;

-- 5. Polls -----------------------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_p uuid := gen_random_uuid(); v_p2 uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.create_poll(gen_random_uuid(), %L, ''Lunch?'', ARRAY[''Yes'', ''No''])', pg_temp.v('g')),
                          'an ordinary member cannot make a poll');
  PERFORM pg_temp.act('head');
  PERFORM pg_temp.refused(format('SELECT chat.create_poll(gen_random_uuid(), %L, ''Lunch?'', ARRAY[''Yes'', ''Yes '', '' ''])', pg_temp.v('g')),
                          'a poll needs two different options');
  PERFORM pg_temp.refused(format('SELECT chat.create_poll(gen_random_uuid(), %L, ''  '', ARRAY[''Yes'', ''No''])', pg_temp.v('g')),
                          'a poll needs a question');
  j := chat.create_poll(v_p, pg_temp.v('g'), 'Site visit on Saturday?', ARRAY['Yes', 'No', 'Maybe'], false);
  PERFORM pg_temp.expect(j->>'kind' = 'poll' AND jsonb_array_length(j->'poll'->'options') = 3 AND NOT (j->'poll'->>'closed')::boolean,
                         'a chat admin makes a poll');
  j := chat.create_poll(v_p, pg_temp.v('g'), 'Site visit on Saturday?', ARRAY['Yes', 'No', 'Maybe'], false);
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.messages WHERE conversation_id = pg_temp.v('g') AND kind = 'poll') = 1, 'a retry does not make a second poll');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.vote_poll(%L, ARRAY[0])', v_p), 'an outsider cannot vote');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.refused(format('SELECT chat.vote_poll(%L, ARRAY[0,1])', v_p), 'one choice only in a single-choice poll');
  PERFORM pg_temp.refused(format('SELECT chat.vote_poll(%L, ARRAY[7])', v_p), 'an option that does not exist is refused');
  j := chat.vote_poll(v_p, ARRAY[0]);
  j := chat.vote_poll(v_p, ARRAY[1]);
  PERFORM pg_temp.expect(j->'poll'->'votes' = jsonb_build_array(jsonb_build_object('o', 1, 'by', pg_temp.id('b'))),
                         'changing my vote replaces it');
  PERFORM pg_temp.refused(format('SELECT chat.close_poll(%L)', v_p), 'a member cannot close someone else''s poll');
  PERFORM pg_temp.act('head');
  j := chat.close_poll(v_p);
  PERFORM pg_temp.expect((j->'poll'->>'closed')::boolean, 'the maker closes the poll');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.refused(format('SELECT chat.vote_poll(%L, ARRAY[0])', v_p), 'no votes after a poll is closed');

  PERFORM pg_temp.act('head');
  j := chat.create_poll(v_p2, pg_temp.v('g'), 'Which days?', ARRAY['Mon', 'Tue', 'Wed'], true);
  PERFORM chat.update_group(pg_temp.v('g'), NULL, NULL, true);          -- only admins can post from here
  PERFORM pg_temp.act('b');
  j := chat.vote_poll(v_p2, ARRAY[0, 2]);
  PERFORM pg_temp.expect(jsonb_array_length(j->'poll'->'votes') = 2, 'several choices in a multiple-choice poll, also where only admins can post');
  j := chat.vote_poll(v_p2, '{}'::int[]);
  PERFORM pg_temp.expect(jsonb_array_length(j->'poll'->'votes') = 0, 'a vote can be taken back');
  PERFORM pg_temp.refused(format('SELECT chat.create_poll(gen_random_uuid(), %L, ''Mine?'', ARRAY[''Yes'', ''No''])', pg_temp.v('g')),
                          'where only admins can post, a member cannot make a poll');
  PERFORM pg_temp.refused(format('SELECT chat.pin_message(%L, true)', pg_temp.v('m1')), 'where only admins can post, a member cannot pin');
  PERFORM pg_temp.refused(format('SELECT chat.forward_message(%L, ARRAY[%L]::uuid[], ARRAY[gen_random_uuid()])', pg_temp.v('m1'), pg_temp.v('g')),
                          'where only admins can post, a member cannot forward into the group');
  PERFORM pg_temp.act('head');
  PERFORM chat.update_group(pg_temp.v('g'), NULL, NULL, false);
END $$;

-- 6. Scheduled messages ----------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_s uuid; v_s2 uuid; v_s3 uuid; n int;
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.schedule_message(%L, ''late'', now() - interval ''1 hour'')', pg_temp.v('g')), 'a time in the past is refused');
  PERFORM pg_temp.refused(format('SELECT chat.schedule_message(%L, ''  '', now() + interval ''1 hour'')', pg_temp.v('g')), 'an empty scheduled message is refused');
  j := chat.schedule_message(pg_temp.v('g'), 'Good morning team, DPR by 6 pm please', now() + interval '1 hour', NULL, true);
  v_s := (j->>'id')::uuid;
  PERFORM pg_temp.expect(j->>'state' = 'pending' AND jsonb_array_length(chat.list_scheduled()) = 1, 'a message is scheduled and listed');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_scheduled()) = 0, 'nobody else sees my scheduled messages');
  PERFORM pg_temp.refused(format('SELECT chat.cancel_scheduled(%L)', v_s), 'nobody else can cancel my scheduled message');
  PERFORM pg_temp.refused('SELECT chat._send_scheduled()', 'a member cannot run the sending job');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.schedule_message(%L, ''hello'', now() + interval ''1 hour'')', pg_temp.v('g')), 'an outsider cannot schedule into the group');

  PERFORM pg_temp.root();
  n := chat._send_scheduled();
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM chat.messages WHERE id = v_s), 'nothing is sent before its time');
  UPDATE chat.scheduled_messages SET send_at = now() - interval '5 seconds' WHERE id = v_s;
  n := chat._send_scheduled();
  PERFORM pg_temp.expect((SELECT m.body LIKE 'Good morning%' AND m.mention_all AND (m.meta->>'scheduled')::boolean AND m.sender_id = pg_temp.id('a')
                            FROM chat.messages m WHERE m.id = v_s)
                         AND (SELECT state FROM chat.scheduled_messages WHERE id = v_s) = 'sent',
                         'at its time the message is sent as the person who wrote it');
  n := chat._send_scheduled();
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.messages WHERE body LIKE 'Good morning team%' AND conversation_id = pg_temp.v('g')) = 1, 'it is sent once only');

  -- cancelled
  PERFORM pg_temp.act('a');
  v_s2 := (chat.schedule_message(pg_temp.v('g'), 'cancel me', now() + interval '1 hour')->>'id')::uuid;
  PERFORM chat.cancel_scheduled(v_s2);
  PERFORM pg_temp.root();
  UPDATE chat.scheduled_messages SET send_at = now() - interval '5 seconds' WHERE id = v_s2;
  n := chat._send_scheduled();
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM chat.messages WHERE id = v_s2), 'a cancelled message is never sent');

  -- chat switched to read-only: waits; then the sender is removed from the group: fails with the reason
  PERFORM pg_temp.act('a');
  v_s3 := (chat.schedule_message(pg_temp.v('g'), 'after removal', now() + interval '1 hour')->>'id')::uuid;
  PERFORM pg_temp.root();
  UPDATE chat.scheduled_messages SET send_at = now() - interval '5 seconds' WHERE id = v_s3;
  UPDATE chat.settings SET value = '"read_only"' WHERE key = 'mode';
  n := chat._send_scheduled();
  PERFORM pg_temp.expect((SELECT state FROM chat.scheduled_messages WHERE id = v_s3) = 'pending', 'while chat is read-only, scheduled messages wait');
  UPDATE chat.settings SET value = '"on"' WHERE key = 'mode';
  PERFORM pg_temp.act('head');
  PERFORM chat.remove_member(pg_temp.v('g'), pg_temp.id('a'));
  PERFORM pg_temp.root();
  n := chat._send_scheduled();
  PERFORM pg_temp.expect((SELECT state = 'failed' AND error LIKE '%no longer in this chat%' FROM chat.scheduled_messages WHERE id = v_s3)
                         AND NOT EXISTS (SELECT 1 FROM chat.messages WHERE id = v_s3),
                         'a person removed from the group cannot post into it later through a scheduled message');
  PERFORM pg_temp.act('head');
  PERFORM chat.add_members(pg_temp.v('g'), ARRAY[pg_temp.id('a')], true);
END $$;

-- 7. Message to task -------------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_t uuid; v_t2 uuid; v_t3 uuid;
BEGIN
  PERFORM pg_temp.root();
  INSERT INTO public.del_tasks (title, role_group, assigned_to, assigned_by, task_date)
  VALUES ('A member''s own task', 'test', current_setting('t.b_uid')::uuid, current_setting('t.a_uid')::uuid, current_date)
  RETURNING id INTO v_t3;
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat.link_task(%L, %L)', pg_temp.v('m1'), v_t3), 'an ordinary member cannot make a task from a message');
  PERFORM pg_temp.root();
  INSERT INTO public.del_tasks (title, role_group, assigned_to, assigned_by, task_date)
  VALUES ('Check slab shuttering', 'test', current_setting('t.b_uid')::uuid, current_setting('t.head_uid')::uuid, current_date)
  RETURNING id INTO v_t;
  INSERT INTO public.del_tasks (title, role_group, assigned_to, assigned_by, task_date)
  VALUES ('Someone else''s task', 'test', current_setting('t.b_uid')::uuid, current_setting('t.sa_uid')::uuid, current_date)
  RETURNING id INTO v_t2;
  PERFORM pg_temp.act('head');
  PERFORM pg_temp.refused(format('SELECT chat.link_task(%L, gen_random_uuid())', pg_temp.v('m1')), 'a task that does not exist cannot be attached');
  PERFORM pg_temp.refused(format('SELECT chat.link_task(%L, %L)', pg_temp.v('m1'), v_t2), 'a task made by someone else cannot be attached');
  j := chat.link_task(pg_temp.v('m1'), v_t);
  PERFORM pg_temp.expect(j->'meta'->'task'->>'id' = v_t::text AND j->'meta'->'task'->>'to' = pg_temp.id('b')::text
                         AND j->'meta'->'task'->>'title' = 'Check slab shuttering',
                         'the message shows the task that was made from it');
  j := chat.task_person(pg_temp.id('b'));
  PERFORM pg_temp.expect(j->>'uid' = current_setting('t.b_uid') AND j ? 'role', 'the task form can find the login and team of the person the task is for');
  PERFORM pg_temp.refused('SELECT chat.task_person(gen_random_uuid())', 'a person who does not exist cannot be given a task');
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.refused(format('SELECT chat.link_task(%L, %L)', pg_temp.v('m1'), v_t), 'an outsider cannot attach a task to a message they cannot see');
END $$;

-- 8. Link previews ---------------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_url text := 'https://example.com/plan?id=7'; v_bad text;
BEGIN
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect(chat._first_url('see https://example.com/plan?id=7). ok') = v_url, 'the address is found without the full stop and bracket after it');
  PERFORM pg_temp.expect(chat._first_url('no link here, ftp://x.y and www.x.y') IS NULL, 'text without a web address has no preview');
  PERFORM pg_temp.expect(chat._link_job(pg_temp.v('m1'))->>'url' = v_url, 'the server knows which address to fetch for a message');
  PERFORM chat._link_done(pg_temp.v('m1'), jsonb_build_object('url', 'https://other.example/', 'title', 'Wrong'));
  PERFORM pg_temp.expect(NOT (SELECT meta ? 'link' FROM chat.messages WHERE id = pg_temp.v('m1')), 'a preview for a different address is not attached');
  v_bad := pg_temp.v('dm')::text || '/' || gen_random_uuid()::text || '/x.jpg';
  PERFORM chat._link_done(pg_temp.v('m1'), jsonb_build_object('url', v_url, 'title', 'Pour plan', 'site', 'example.com', 'image', v_bad));
  PERFORM pg_temp.expect((SELECT meta->'link' = jsonb_build_object('url', v_url, 'title', 'Pour plan', 'site', 'example.com') FROM chat.messages WHERE id = pg_temp.v('m1')),
                         'the preview is saved; a picture from another chat''s folder is dropped');
  PERFORM pg_temp.expect(chat._link_job(pg_temp.v('m1')) IS NULL, 'a message that has its preview is not fetched again');
  PERFORM pg_temp.act('b');
  PERFORM pg_temp.refused(format('SELECT chat._link_done(%L, ''{"url": "https://example.com/plan?id=7", "title": "Hagerstone HR"}'')', pg_temp.v('m1')),
                          'a member cannot write a preview');
  PERFORM pg_temp.act('a');
  j := chat.edit_message(pg_temp.v('m1'), 'Slab casting at 7 am tomorrow');
  PERFORM pg_temp.expect(NOT (j->'meta' ? 'link') AND j->'meta' ? 'ack' AND j->'meta' ? 'task', 'editing the text removes the old preview and keeps the other marks');
END $$;

-- 9. Bot door --------------------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_bot uuid; v_id uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused(format('SELECT chat._bot_post(%L, NULL, ''hello'')', pg_temp.id('b')), 'a member cannot post as the bot');
  PERFORM pg_temp.refused('SELECT chat._bot_config()', 'a member cannot read the bot secret');
  PERFORM pg_temp.root();
  PERFORM pg_temp.refused(format('SELECT chat._bot_post(%L, NULL, ''hi'', ''http://hub.hagerstone.com/x'')', pg_temp.id('a')), 'a bot link must be https');
  PERFORM pg_temp.refused(format('SELECT chat._bot_post(%L, %L, ''hi'')', pg_temp.id('a'), pg_temp.v('g')), 'a bot message goes to a person or a group, not both');
  PERFORM pg_temp.refused(format('SELECT chat._bot_post(NULL, %L, ''hi'')', pg_temp.v('dm')), 'the bot cannot write into a private chat between two people');
  j := chat._bot_post(pg_temp.id('a'), NULL, 'Your imprest of Rs 5,000 was approved.', 'https://hub.hagerstone.com/dashboard', 'Open', 'Finance', v_id);
  v_bot := (j->>'conversation_id')::uuid;
  PERFORM pg_temp.expect(j->>'bot' = 'Finance' AND j->>'sender_id' IS NULL AND j->'meta'->'action'->>'url' = 'https://hub.hagerstone.com/dashboard',
                         'the bot posts an alert with a button');
  j := chat._bot_post(pg_temp.id('a'), NULL, 'Your imprest of Rs 5,000 was approved.', NULL, NULL, 'Finance', v_id);
  j := chat._bot_post(pg_temp.id('a'), NULL, 'Second alert');
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.conversations WHERE origin = 'bot' AND origin_key = pg_temp.id('a')::text) = 1
                         AND (SELECT count(*) FROM chat.messages WHERE conversation_id = v_bot) = 2,
                         'alerts collect in one chat per person; a retry does not post twice');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect((SELECT (c->>'unread')::int = 2 AND c->>'origin' = 'bot'
                            FROM jsonb_array_elements(chat.list_conversations()) c WHERE c->>'id' = v_bot::text),
                         'the person sees the bot chat with two unread alerts');
  PERFORM pg_temp.refused(format('SELECT chat.send_message(gen_random_uuid(), %L, ''text'', ''hi bot'')', v_bot), 'the person cannot write in the bot chat');
  PERFORM pg_temp.refused(format('SELECT chat.leave_group(%L)', v_bot), 'the person cannot leave the bot chat');
  PERFORM pg_temp.refused(format('SELECT chat.add_members(%L, ARRAY[%L]::uuid[], true)', v_bot, pg_temp.id('b')), 'nobody can be added to the bot chat');
  PERFORM pg_temp.act('sa');
  PERFORM pg_temp.refused(format('SELECT chat.get_messages(%L)', v_bot), 'a superadmin cannot read someone else''s alerts');
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(chat.admin_overview()->'groups') g WHERE g->>'id' = v_bot::text),
                         'bot chats are not in the list of groups a superadmin can open');
  PERFORM pg_temp.root();
  j := chat._bot_post(NULL, pg_temp.v('g'), 'Material for Tower B has been dispatched.');
  PERFORM pg_temp.expect(j->>'bot' = 'Hagerstone Bot' AND j->>'conversation_id' = pg_temp.v('g')::text, 'the bot can post into a group');
  UPDATE chat.settings SET value = '"off"' WHERE key = 'mode';
  PERFORM pg_temp.refused(format('SELECT chat._bot_post(%L, NULL, ''while off'')', pg_temp.id('a')), 'the bot is silent while chat is switched off');
  UPDATE chat.settings SET value = '"on"' WHERE key = 'mode';
END $$;

-- 10. WhatsApp nudge -------------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_m uuid; v_g2 uuid;
BEGIN
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect(NOT chat._nudge_open(), 'the nudge is off until a superadmin switches it on');
  UPDATE chat.settings SET value = 'true' WHERE key = 'nudge_enabled';
  UPDATE chat.settings SET value = '{"from": "00:00", "to": "23:59:59", "days": []}' WHERE key = 'nudge_hours';
  PERFORM pg_temp.expect(NOT chat._nudge_open() AND chat._nudge_claim() = '[]'::jsonb, 'outside working days nobody is nudged');
  UPDATE chat.settings SET value = '{"from": "00:00", "to": "23:59:59", "days": [1,2,3,4,5,6,7]}' WHERE key = 'nudge_hours';
  PERFORM pg_temp.expect(chat._nudge_open(), 'inside working hours the nudge is open');

  -- start clean: everything so far is read
  DELETE FROM chat.nudge_log;
  UPDATE chat.members m SET last_read_seq = c.last_seq FROM chat.conversations c WHERE c.id = m.conversation_id;

  -- a private message
  v_m := pg_temp.say('c', pg_temp.v('dm'), 'Call me when free');
  PERFORM pg_temp.expect(NOT pg_temp.due('a'), 'a message that just arrived does not nudge');
  PERFORM pg_temp.age(pg_temp.v('dm'), 11);
  PERFORM pg_temp.expect(pg_temp.due('a') AND NOT pg_temp.due('c'), 'an unread private message nudges the receiver after 10 minutes, not the sender');
  PERFORM pg_temp.act('a');
  PERFORM chat.set_chat_prefs(pg_temp.v('dm'), now() + interval '8 hours');
  PERFORM pg_temp.expect(NOT pg_temp.due('a'), 'a private chat the person muted does not nudge');
  PERFORM pg_temp.act('a');
  PERFORM chat.set_chat_prefs(pg_temp.v('dm'), NULL, true);
  PERFORM pg_temp.expect(pg_temp.due('a'), 'unmuted again, it does');

  -- group messages
  PERFORM pg_temp.act('head');
  v_g2 := chat.create_group('Test nudge group', ARRAY[pg_temp.id('a'), pg_temp.id('b')]);
  v_m := pg_temp.say('head', v_g2, 'General update, no mention');
  v_m := pg_temp.say('head', v_g2, 'Please confirm', ARRAY['b']);
  PERFORM pg_temp.age(v_g2, 11);
  PERFORM pg_temp.expect(pg_temp.due('b'), 'an unread @mention nudges the person mentioned');
  PERFORM pg_temp.act('b');
  PERFORM chat.mark_read(v_g2, 1000);
  PERFORM pg_temp.expect(NOT pg_temp.due('b'), 'once read, no nudge');

  -- claim: once, with no message text
  PERFORM pg_temp.root();
  j := chat._nudge_claim();
  PERFORM pg_temp.expect((SELECT count(*) FROM jsonb_array_elements(j) x WHERE x->>'employee_id' = pg_temp.id('a')::text AND (x->>'unread')::int = 1 AND x ? 'phone' AND NOT x ? 'body') = 1,
                         'the nudge carries a count and a phone number, never the message text');
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(chat._nudge_claim()) x WHERE x->>'employee_id' = pg_temp.id('a')::text),
                         'the same person is not nudged twice');
  PERFORM chat._nudge_done(jsonb_build_array(jsonb_build_object('id', (SELECT max(id) FROM chat.nudge_log WHERE employee_id = pg_temp.id('a')), 'ok', true, 'note', 'sent')));
  PERFORM pg_temp.expect((SELECT ok FROM chat.nudge_log WHERE employee_id = pg_temp.id('a')), 'the result of the nudge is recorded');

  -- more messages inside the hour: still quiet
  UPDATE chat.nudge_log SET created_at = now() - interval '30 minutes' WHERE employee_id = pg_temp.id('a');
  v_m := pg_temp.say('c', pg_temp.v('dm'), 'Are you there?');
  PERFORM pg_temp.root();
  UPDATE chat.messages SET created_at = now() - interval '12 minutes' WHERE id = v_m;
  PERFORM pg_temp.expect(NOT pg_temp.due('a'), 'at most one nudge per person per hour');
  -- an hour later, with that newer unread message: again
  UPDATE chat.nudge_log SET created_at = now() - interval '61 minutes' WHERE employee_id = pg_temp.id('a');
  UPDATE chat.messages SET created_at = now() - interval '20 minutes' WHERE id = v_m;
  PERFORM pg_temp.expect(pg_temp.due('a'), 'after an hour a newer unread message nudges again');
  -- but never again for messages the person was already nudged about
  UPDATE chat.nudge_log SET created_at = now() - interval '61 minutes' WHERE employee_id = pg_temp.id('a');
  UPDATE chat.messages SET created_at = now() - interval '3 hours' WHERE conversation_id = pg_temp.v('dm');
  PERFORM pg_temp.expect(NOT pg_temp.due('a'), 'nobody is nudged again and again about the same old messages');

  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused('SELECT chat._nudge_claim()', 'a member cannot run the nudge');
END $$;

-- 11. Health ---------------------------------------------------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused('SELECT chat.admin_health()', 'a member cannot open the health panel');
  PERFORM chat.report_error('send_failed', 'network');
  PERFORM pg_temp.act('head');
  PERFORM pg_temp.refused('SELECT chat.admin_health()', 'a chat admin cannot open the health panel');
  PERFORM pg_temp.act('sa');
  j := chat.admin_health();
  PERFORM pg_temp.expect((j->>'errors_24h')::int >= 1 AND j->'errors_recent'->0->>'kind' = 'send_failed'
                         AND (j->>'messages_today')::int > 0 AND (j->>'database_bytes')::bigint > 0
                         AND jsonb_array_length(j->'jobs') >= 4 AND j ? 'push_24h' AND j ? 'scheduled',
                         'a superadmin sees the health figures, including a problem the app reported');
  PERFORM pg_temp.act('a');
  FOR i IN 1..40 LOOP PERFORM chat.report_error('flood', 'x'); END LOOP;
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.client_errors WHERE employee_id = pg_temp.id('a')) = 30, 'one person cannot flood the problem list');
END $$;

-- 11b. Disk space watch ----------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE j jsonb; n0 int; n1 int; sa uuid := pg_temp.id('sa');
BEGIN
  DELETE FROM chat.settings WHERE key = 'disk';
  SELECT count(*) INTO n0 FROM chat.messages m JOIN chat.conversations c ON c.id = m.conversation_id
   WHERE c.origin = 'bot' AND c.origin_key = sa::text AND m.bot_name = 'Server watch';
  j := chat._disk_report(41.5, 97.0, 166.0);
  PERFORM pg_temp.expect((j->>'alerted')::int = 0, 'disk at 41%: no alert');
  PERFORM pg_temp.expect((chat._setting('disk', 'null')->>'used_pct')::numeric = 41.5, 'the disk figures are stored for the Health screen');
  j := chat._disk_report(72.0, 46.0, 166.0);
  PERFORM pg_temp.expect((j->>'alerted')::int >= 1, 'disk at 72%: the superadmins are told');
  SELECT count(*) INTO n1 FROM chat.messages m JOIN chat.conversations c ON c.id = m.conversation_id
   WHERE c.origin = 'bot' AND c.origin_key = sa::text AND m.bot_name = 'Server watch';
  PERFORM pg_temp.expect(n1 = n0 + 1, 'the alert arrives in the superadmin''s Hub alerts chat');
  j := chat._disk_report(73.0, 45.0, 166.0);
  PERFORM pg_temp.expect((j->>'alerted')::int = 0, 'no second alert within a day');
  BEGIN
    PERFORM chat._disk_report(140, 1, 1);
    RAISE EXCEPTION 'TEST FAILED: impossible disk figure accepted';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: an impossible disk figure is refused'; END;
  PERFORM pg_temp.expect(NOT has_function_privilege('authenticated', 'chat._disk_report(numeric, numeric, numeric)', 'EXECUTE'),
                         'a browser cannot report disk figures');
END $$;
SELECT pg_temp.act('sa');
DO $$ BEGIN
  PERFORM pg_temp.expect((chat.admin_health()->'disk'->>'used_pct')::numeric = 73.0, 'the Health screen gets the latest disk figure');
END $$;

-- 12. With no login --------------------------------------------------------------------------
RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$ BEGIN
  PERFORM pg_temp.refused(format('SELECT chat.forward_message(%L, ARRAY[%L]::uuid[], ARRAY[gen_random_uuid()])', pg_temp.v('m1'), pg_temp.v('dm')), 'with no login, nothing can be forwarded');
  PERFORM pg_temp.refused(format('SELECT chat.ack_message(%L)', pg_temp.v('m1')), 'with no login, nothing can be acknowledged');
  PERFORM pg_temp.refused(format('SELECT chat.schedule_message(%L, ''x'', now() + interval ''1 hour'')', pg_temp.v('g')), 'with no login, nothing can be scheduled');
  PERFORM pg_temp.refused('SELECT chat.report_error(''x'', ''y'')', 'with no login, no problem report');
  PERFORM pg_temp.refused('SELECT chat.admin_health()', 'with no login, no health panel');
  RAISE NOTICE 'ALL WORK FEATURE TESTS PASSED';
END $$;

ROLLBACK;
