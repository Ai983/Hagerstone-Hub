-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 96: who gets a notification, and for what
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept,
-- no realtime event and no call to the push function leaves the database (pg_net
-- only sends after a commit). Safe on the live server.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_96_push_tests.sql
-- Every check prints "ok: …"; a failure stops with "TEST FAILED".
-- The real delivery to a browser is tested by e2e/push.e2e.ts.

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

-- Real pending notifications (if any) must not mix with the test's own rows.
UPDATE chat.push_outbox SET next_try_at = now() + interval '1 hour' WHERE state = 'pending';

DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a','b','c'];
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'admin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.head', r.id::text, false), set_config('t.head_uid', r.auth_user_id::text, false);
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
              AND NOT EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = e.id)
            ORDER BY e.created_at LIMIT 3 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 3 OR current_setting('t.head', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need an admin and three members';
  END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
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

-- Who has a notification waiting for this message (as letters, sorted): 'bc', '', …
CREATE FUNCTION pg_temp.queued(msg uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT COALESCE(string_agg(k, '' ORDER BY k), '')
    FROM chat.push_outbox o
    JOIN unnest(ARRAY['a','b','c','head']) k ON current_setting('t.' || k)::uuid = o.employee_id
   WHERE o.message_id = msg
$$;

CREATE FUNCTION pg_temp.say(who text, conv uuid, body text, mentions text[] DEFAULT NULL, everyone boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v_id uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act(who);
  PERFORM chat.send_message(v_id, conv, 'text', body, NULL,
            (SELECT array_agg(pg_temp.id(m)) FROM unnest(mentions) m), everyone);
  RETURN v_id;
END $$;

CREATE FUNCTION pg_temp.device(who text, tag text) RETURNS uuid LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.act(who);
  RETURN chat.register_push('https://fcm.googleapis.com/fcm/send/test-' || tag, repeat('A', 87), repeat('B', 22), 'test browser');
END $$;

-- 1. Registering a device ----------------------------------------------------------------
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM pg_temp.refused($q$SELECT chat.register_push('https://evil.example/hook', repeat('A', 87), repeat('B', 22))$q$,
                          'an address that is not a real push service is refused');
  PERFORM pg_temp.refused($q$SELECT chat.register_push('http://fcm.googleapis.com/fcm/send/x', repeat('A', 87), repeat('B', 22))$q$,
                          'a non-https address is refused');
  PERFORM pg_temp.refused($q$SELECT chat.register_push('https://fcm.googleapis.com.evil.example/x', repeat('A', 87), repeat('B', 22))$q$,
                          'a look-alike address is refused');
  PERFORM pg_temp.refused($q$SELECT chat.register_push('https://10.0.0.5/fcm.googleapis.com/x', repeat('A', 87), repeat('B', 22))$q$,
                          'an internal address is refused');
  PERFORM pg_temp.refused($q$SELECT chat.register_push('https://fcm.googleapis.com/fcm/send/x', 'short', repeat('B', 22))$q$,
                          'broken keys are refused');
  PERFORM pg_temp.expect(chat.push_test() = 0, 'a test notification with no device goes nowhere');
END $$;

SELECT pg_temp.device('b', 'shared');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 1, 'a device is registered for the person who allowed it');
END $$;
SELECT pg_temp.device('b', 'shared');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 1, 'registering the same device again does not duplicate it');
END $$;

-- the same browser, now signed in as someone else
SELECT pg_temp.device('c', 'shared');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 1, 'the browser now belongs to the person who signed in');
END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 0, 'and no longer to the person before');
  PERFORM chat.unregister_push('https://fcm.googleapis.com/fcm/send/test-shared');
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 1, 'nobody can remove another person''s device');
  PERFORM chat.unregister_push('https://fcm.googleapis.com/fcm/send/test-shared');
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 0, 'signing out removes the device');
END $$;

DO $$ BEGIN
  FOR i IN 1..12 LOOP PERFORM pg_temp.device('c', 'many-' || i); END LOOP;
  PERFORM pg_temp.act('c');
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 10, 'at most 10 devices are kept per person');
  PERFORM set_config('role', 'postgres', true);
  DELETE FROM chat.push_subscriptions WHERE employee_id = pg_temp.id('c');
END $$;

-- 2. Who gets a notification ----------------------------------------------------------------
-- a and b have a device; c and the head have none yet.
SELECT pg_temp.device('a', 'a1');
SELECT pg_temp.device('b', 'b1');
SELECT pg_temp.act('a');
SELECT set_config('t.dm', chat.start_dm(pg_temp.id('b'))::text, false);

DO $$
DECLARE dm uuid := current_setting('t.dm')::uuid; m uuid;
BEGIN
  m := pg_temp.say('a', dm, 'site visit at 4');
  PERFORM set_config('t.m_dm', m::text, false);
  PERFORM pg_temp.expect(pg_temp.queued(m) = 'b', 'a private message notifies the other person, not the sender');

  PERFORM pg_temp.act('b');
  PERFORM chat.set_chat_prefs(dm, now() + interval '8 hours');
  m := pg_temp.say('a', dm, 'muted now');
  PERFORM pg_temp.expect(pg_temp.queued(m) = '', 'a muted chat stays silent');

  PERFORM pg_temp.act('b');
  PERFORM chat.set_chat_prefs(dm, NULL, true, NULL, true);
  m := pg_temp.say('a', dm, 'archived now');
  PERFORM pg_temp.expect(pg_temp.queued(m) = '', 'an archived chat stays silent');
  PERFORM pg_temp.act('b');
  PERFORM chat.set_chat_prefs(dm, NULL, false, NULL, false);
END $$;

SELECT pg_temp.act('head');
SELECT set_config('t.g', chat.create_group('Push test group', ARRAY[pg_temp.id('a'), pg_temp.id('b'), pg_temp.id('c')])::text, false);

DO $$
DECLARE g uuid := current_setting('t.g')::uuid; m uuid;
BEGIN
  m := pg_temp.say('a', g, 'hello group');
  PERFORM pg_temp.expect(pg_temp.queued(m) = 'b', 'in a group, only people with a device get a row (c and the head have none)');

  PERFORM pg_temp.device('c', 'c1');
  PERFORM pg_temp.act('b');
  PERFORM chat.set_chat_prefs(g, now() + interval '8 hours');
  m := pg_temp.say('a', g, 'b has muted this group');
  PERFORM pg_temp.expect(pg_temp.queued(m) = 'c', 'a person who muted the group is left out');

  m := pg_temp.say('a', g, '@b please check', ARRAY['b']);
  PERFORM pg_temp.expect(pg_temp.queued(m) = 'bc', 'a mention gets through a mute');

  m := pg_temp.say('a', g, '@all meeting', NULL, true);
  PERFORM set_config('t.m_all', m::text, false);
  PERFORM pg_temp.expect(pg_temp.queued(m) = 'bc', '@all gets through a mute');

  PERFORM pg_temp.act('head');
  PERFORM chat.remove_member(g, pg_temp.id('c'));
  m := pg_temp.say('a', g, 'c was removed');
  PERFORM pg_temp.expect(pg_temp.queued(m) = '', 'a person removed from the group gets nothing more');
END $$;

-- 3. What the notification says --------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE
  dm uuid := current_setting('t.dm')::uuid;
  g uuid := current_setting('t.g')::uuid;
  v jsonb; p jsonb; a_name text; n int;
BEGIN
  SELECT e.name INTO a_name FROM public.employees e WHERE e.id = pg_temp.id('a');
  v := chat._push_claim(200);

  SELECT x->'payload' INTO p FROM jsonb_array_elements(v) x
   WHERE x->'payload'->>'message' = current_setting('t.m_dm');
  PERFORM pg_temp.expect(p->>'title' = a_name AND p->>'body' = 'site visit at 4',
                         'private chat: the title is the sender, the text is the message');
  PERFORM pg_temp.expect(p->>'url' = '/chat/' || dm AND p->>'tag' = dm::text, 'tapping it opens that chat');
  PERFORM pg_temp.expect((p->>'badge')::int >= 1, 'it carries the unread count for the app icon');

  SELECT x->'payload' INTO p FROM jsonb_array_elements(v) x
   WHERE x->'payload'->>'message' = current_setting('t.m_all') AND x->'subs'->0->>'endpoint' LIKE '%test-b1';
  PERFORM pg_temp.expect(p->>'title' = 'Push test group' AND p->>'body' = split_part(a_name, ' ', 1) || ': @all meeting',
                         'group: the title is the group, the text starts with who wrote it');

  SELECT count(*) INTO n FROM jsonb_array_elements(v) x WHERE jsonb_array_length(x->'subs') <> 1;
  PERFORM pg_temp.expect(n = 0, 'each notification goes only to its own person''s devices');
  PERFORM pg_temp.expect(jsonb_array_length(chat._push_claim(200)) = 0, 'a notification handed out is not handed out twice');
END $$;

-- already read / deleted before the notification went out
DO $$
DECLARE dm uuid := current_setting('t.dm')::uuid; m1 uuid; m2 uuid; m3 uuid; v jsonb;
BEGIN
  m1 := pg_temp.say('a', dm, 'read before push');
  PERFORM pg_temp.act('b');
  PERFORM chat.mark_read(dm);
  m2 := pg_temp.say('a', dm, 'deleted before push');
  PERFORM chat.delete_message(m2, true);
  m3 := pg_temp.say('a', dm, 'x', NULL, false);
  PERFORM set_config('role', 'postgres', true);
  v := chat._push_claim(200);
  PERFORM pg_temp.expect((SELECT state || ':' || note FROM chat.push_outbox WHERE message_id = m1) = 'skipped:already read',
                         'no notification for a message already read on another device');
  PERFORM pg_temp.expect((SELECT state || ':' || note FROM chat.push_outbox WHERE message_id = m2) = 'skipped:deleted',
                         'no notification for a message deleted for everyone');
  PERFORM pg_temp.expect(jsonb_array_length(v) = 1 AND v->0->'payload'->>'message' = m3::text, 'the unread one is still sent');
  PERFORM set_config('t.m3', m3::text, false);
END $$;

-- a photo without a caption
DO $$
DECLARE dm uuid := current_setting('t.dm')::uuid; m uuid := gen_random_uuid(); v jsonb;
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM chat.send_message(m, dm, 'image', NULL, NULL, NULL, false, jsonb_build_array(jsonb_build_object(
    'path', dm || '/' || m || '/photo.jpg', 'name', 'photo.jpg', 'mime', 'image/jpeg', 'size', 1000, 'w', 10, 'h', 10)));
  PERFORM set_config('role', 'postgres', true);
  v := chat._push_claim(200);
  PERFORM pg_temp.expect(v->0->'payload'->>'body' = U&'\+01F4F7 Photo', 'a photo shows as "Photo" with a camera');
END $$;

-- 4. Results coming back from the push service ---------------------------------------------
DO $$
DECLARE
  m3 uuid := current_setting('t.m3')::uuid;
  o bigint; s uuid;
BEGIN
  SELECT id INTO o FROM chat.push_outbox WHERE message_id = m3;
  SELECT id INTO s FROM chat.push_subscriptions WHERE employee_id = pg_temp.id('b');

  PERFORM chat._push_done(jsonb_build_array(jsonb_build_object('id', o, 'ok', false, 'note', '503', 'failed_subs', jsonb_build_array(s))));
  PERFORM pg_temp.expect((SELECT state FROM chat.push_outbox WHERE id = o) = 'pending'
                         AND (SELECT fail_count FROM chat.push_subscriptions WHERE id = s) = 1,
                         'a failed send stays in the queue for another try');
  PERFORM pg_temp.expect((SELECT next_try_at > now() FROM chat.push_outbox WHERE id = o), 'and waits a little before the next try');

  UPDATE chat.push_outbox SET attempts = 6 WHERE id = o;
  PERFORM chat._push_done(jsonb_build_array(jsonb_build_object('id', o, 'ok', false, 'note', '503', 'failed_subs', jsonb_build_array(s))));
  PERFORM pg_temp.expect((SELECT state FROM chat.push_outbox WHERE id = o) = 'failed', 'after 6 tries it is closed as failed');

  UPDATE chat.push_outbox SET state = 'pending', attempts = 1, done_at = NULL WHERE id = o;
  PERFORM chat._push_done(jsonb_build_array(jsonb_build_object('id', o, 'ok', true, 'ok_subs', jsonb_build_array(s))));
  PERFORM pg_temp.expect((SELECT state FROM chat.push_outbox WHERE id = o) = 'sent'
                         AND (SELECT last_ok_at IS NOT NULL AND fail_count = 0 FROM chat.push_subscriptions WHERE id = s),
                         'a successful send is closed and the device is marked healthy');

  UPDATE chat.push_outbox SET state = 'pending', attempts = 1, done_at = NULL WHERE id = o;
  PERFORM chat._push_done(jsonb_build_array(jsonb_build_object('id', o, 'ok', false, 'note', '410', 'gone_subs', jsonb_build_array(s))));
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM chat.push_subscriptions WHERE id = s),
                         'a device the push service reports as gone is removed');
  PERFORM pg_temp.expect((SELECT state FROM chat.push_outbox WHERE id = o) = 'skipped', 'and with no device left the notification is dropped');
END $$;

-- 5. Test notification, and its limit --------------------------------------------------------
SELECT pg_temp.device('b', 'b2');
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM pg_temp.expect(chat.push_test() = 1, 'a test notification is queued for my own device');
  FOR i IN 1..4 LOOP PERFORM chat.push_test(); END LOOP;
  PERFORM pg_temp.refused('SELECT chat.push_test()', 'more than 5 tests in 10 minutes is refused');
END $$;
RESET ROLE;
DO $$
DECLARE v jsonb := chat._push_claim(200);
BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(v) = 5 AND v->0->'payload'->>'kind' = 'test'
                         AND v->0->'subs'->0->>'endpoint' LIKE '%test-b2',
                         'the test goes only to the person who asked');
END $$;

-- 6. A person switched off in the Hub ----------------------------------------------------------
DO $$
DECLARE dm uuid := current_setting('t.dm')::uuid; m uuid;
BEGIN
  UPDATE public.employees SET is_active = false WHERE id = pg_temp.id('b');
  m := pg_temp.say('a', dm, 'to someone who left the company');
  PERFORM set_config('role', 'postgres', true);
  PERFORM pg_temp.expect(pg_temp.queued(m) = '', 'a deactivated employee gets no notifications');
END $$;

-- 7. The browser cannot reach the inner workings -----------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM pg_temp.refused('SELECT chat._push_claim(10)', 'a signed-in person cannot read the notification queue');
  PERFORM pg_temp.refused('SELECT chat._push_config()', 'a signed-in person cannot read the signing key');
  PERFORM pg_temp.refused($q$SELECT chat._push_done('[]'::jsonb)$q$, 'a signed-in person cannot change delivery results');
  PERFORM pg_temp.refused('SELECT chat._queue_push(NULL)', 'a signed-in person cannot queue notifications directly');
  PERFORM pg_temp.refused('SELECT count(*) FROM chat.push_subscriptions', 'a signed-in person cannot read the device table');
  PERFORM pg_temp.refused('SELECT count(*) FROM chat.push_outbox', 'a signed-in person cannot read the queue table');
END $$;

RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$ BEGIN
  PERFORM pg_temp.refused($q$SELECT chat.register_push('https://fcm.googleapis.com/fcm/send/x', repeat('A', 87), repeat('B', 22))$q$,
                          'with no login, a device cannot be registered');
  PERFORM pg_temp.refused('SELECT chat.push_test()', 'with no login, no test notification');
  RAISE NOTICE 'ALL PUSH TESTS PASSED';
END $$;

ROLLBACK;
