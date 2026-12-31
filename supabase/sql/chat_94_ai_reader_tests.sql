-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 94: the AI reading group chats (the rules around it)
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept,
-- no message, notification or call leaves the database. Safe on the live server.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_94_ai_reader_tests.sql
-- Every check prints "ok: …"; a failure stops with "TEST FAILED".
-- The AI itself is not called here: the test plays its part and hands in notes,
-- good and bad, to see what the database accepts.

BEGIN;

UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';
UPDATE chat.settings SET value = '"on"' WHERE key = 'mode';
UPDATE chat.settings SET value = 'false' WHERE key = 'ai_reader_enabled';
UPDATE chat.settings SET value = jsonb_set(value, '{monthly_limit_usd}', '50') WHERE key = 'ai';
UPDATE chat.ai_log SET cost_usd = 0;

DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a', 'b'];
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin'
   ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
              AND (SELECT count(*) FROM public.employees x WHERE x.auth_user_id = e.auth_user_id) = 1
            ORDER BY e.created_at LIMIT 2 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 2 OR current_setting('t.sa', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need a superadmin and two members';
  END IF;
END $$;
UPDATE chat.settings
   SET value = jsonb_build_object('model', 'claude-haiku-5-5', 'quiet_minutes', 3, 'digest_at', '18:30',
                                  'show_to', jsonb_build_array(current_setting('t.sa')))
 WHERE key = 'ai_reader';

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;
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
CREATE FUNCTION pg_temp.uid(who text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || who || '_uid')::uuid $$;
CREATE FUNCTION pg_temp.v(k text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || k)::uuid $$;
CREATE FUNCTION pg_temp.keep(k text, val uuid) RETURNS void LANGUAGE sql AS $$ SELECT set_config('t.' || k, val::text, false); $$;
CREATE FUNCTION pg_temp.calls() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM net.http_request_queue q WHERE q.url LIKE '%/chat-ai'
$$;
-- a person writes in the test group; the group then falls quiet
CREATE FUNCTION pg_temp.say(who text, txt text, extra jsonb DEFAULT NULL) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE m chat.messages;
BEGIN
  m := chat._insert_message(gen_random_uuid(), pg_temp.v('g'), pg_temp.id(who), 'text', txt, NULL, NULL, false, NULL, false, extra, NULL, now());
  UPDATE chat.conversations SET last_message_at = now() - interval '5 minutes' WHERE id = pg_temp.v('g');
  RETURN m.seq;
END $$;
-- the one job for the test group out of a claim
CREATE FUNCTION pg_temp.job() RETURNS jsonb LANGUAGE sql AS $$
  SELECT j.value FROM jsonb_array_elements(chat._ai_reader_claim(10)) j WHERE j.value->>'conversation_id' = pg_temp.v('g')::text
$$;
CREATE FUNCTION pg_temp.note(k text, s bigint, by_ text, for_ text, sum text, conf numeric, due text DEFAULT '', task text DEFAULT '', st text DEFAULT '')
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('kind', k, 'seq', s, 'by', by_, 'for', for_, 'summary', sum, 'due', due, 'task_id', task, 'new_state', st, 'confidence', conf)
$$;

DO $$
DECLARE g uuid;
BEGIN
  INSERT INTO chat.conversations (type, title, origin, created_by) VALUES ('group', 'T: site team', 'manual', pg_temp.id('sa')) RETURNING id INTO g;
  INSERT INTO chat.members (conversation_id, employee_id, role)
  VALUES (g, pg_temp.id('sa'), 'admin'), (g, pg_temp.id('a'), 'member'), (g, pg_temp.id('b'), 'member');
  PERFORM pg_temp.keep('g', g);
END $$;

-- 1. Off means off ---------------------------------------------------------------------------
DO $$
DECLARE j jsonb; n0 int := pg_temp.calls();
BEGIN
  PERFORM pg_temp.say('a', 'Old talk from before the AI was switched on');
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect(j ? 'skipped' AND jsonb_array_length(chat._ai_reader_claim(10)) = 0 AND pg_temp.calls() = n0
                         AND NOT EXISTS (SELECT 1 FROM chat.ai_reads WHERE conversation_id = pg_temp.v('g')),
                         'while reading is switched off, no group is read and nothing is called');
END $$;
UPDATE chat.settings SET value = 'true' WHERE key = 'ai_reader_enabled';

-- 2. What is read ----------------------------------------------------------------------------
DO $$
DECLARE j jsonb; jb jsonb; n0 int := pg_temp.calls(); s1 bigint; s2 bigint; s3 bigint; old record;
BEGIN
  -- the test group is older than 15 minutes: it is read from now on, not from its start
  UPDATE chat.conversations SET created_at = now() - interval '2 days' WHERE id = pg_temp.v('g');
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((SELECT a.last_seq FROM chat.ai_reads a WHERE a.conversation_id = pg_temp.v('g')) = 1
                         AND (j->>'called') = 'false' AND pg_temp.job() IS NULL,
                         'messages written before the AI was switched on are not read');
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM chat.ai_reads a JOIN chat.conversations c ON c.id = a.conversation_id
                                      WHERE c.type = 'dm' OR c.origin = 'bot'),
                         'private chats, the alerts chat and the AI chat are never on the reading list');

  s1 := pg_temp.say('sa', 'B, please send the revised BOQ for the site to the client by tomorrow');
  s2 := pg_temp.say('b', 'Ok sir, kal tak bhej dunga');
  s3 := pg_temp.say('a', 'B, which drawing revision should I use for the ceiling?');
  PERFORM set_config('t.s1', s1::text, false), set_config('t.s2', s2::text, false), set_config('t.s3', s3::text, false);

  UPDATE chat.conversations SET last_message_at = now() WHERE id = pg_temp.v('g');
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((j->>'called') = 'false' AND pg_temp.job() IS NULL, 'a group is not read while people are still talking');
  UPDATE chat.conversations SET last_message_at = now() - interval '5 minutes' WHERE id = pg_temp.v('g');
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((j->>'called') = 'true' AND pg_temp.calls() = n0 + 1, 'once the group has been quiet for 3 minutes, the reader is called');

  jb := pg_temp.job();
  PERFORM set_config('t.job', jb::text, false);
  PERFORM pg_temp.expect(jsonb_array_length(jb->'messages') = 3 AND (jb #>> '{messages,0,seq}')::bigint = s1
                         AND jb #>> '{messages,1,text}' = 'Ok sir, kal tak bhej dunga' AND jb #>> '{messages,0,from}' = pg_temp.id('sa')::text
                         AND jsonb_array_length(jb->'members') = 3 AND jb #>> '{group,title}' = 'T: site team'
                         AND jsonb_array_length(jb->'earlier') = 1 AND (jb->>'upto')::bigint = s3 AND jb #>> '{today,date}' ~ '^\d{4}-',
                         'the reader gets the new messages, who is in the group, and a little of what came before');
  PERFORM pg_temp.expect(pg_temp.job() IS NULL, 'a group being read is not handed out a second time');
END $$;

-- 3. What is accepted from the AI -------------------------------------------------------------
DO $$
DECLARE
  jb jsonb := current_setting('t.job')::jsonb;
  s1 bigint := current_setting('t.s1')::bigint; s2 bigint := current_setting('t.s2')::bigint; s3 bigint := current_setting('t.s3')::bigint;
  sa text := pg_temp.id('sa')::text; a text := pg_temp.id('a')::text; b text := pg_temp.id('b')::text;
  f jsonb; r chat.ai_suggestions; rd chat.ai_reads; l chat.ai_log;
BEGIN
  f := chat._ai_reader_finish((jb->>'log_id')::bigint, pg_temp.v('g'), (jb->>'upto')::bigint,
         E'BOQ for the site: B to send the revised BOQ to the client by tomorrow.\nCeiling: A is waiting for B to say which drawing revision to use.',
         jsonb_build_array(
           pg_temp.note('task', s1, sa, b, 'Send the revised BOQ for the site to the client', 0.92, (current_date + 1)::text),
           pg_temp.note('promise', s2, b, b, 'Send the BOQ by tomorrow', 0.8),
           pg_temp.note('question', s3, a, b, 'Which drawing revision to use for the ceiling', 0.85),
           pg_temp.note('task', 1, sa, b, 'About a message from before the AI was on', 0.95),       -- not in this batch
           pg_temp.note('task', 999, sa, b, 'About a message that does not exist', 0.95),
           pg_temp.note('task', s3, a, gen_random_uuid()::text, 'For a person who is not in the group', 0.95),
           pg_temp.note('promise', s3, a, a, 'Not sure about this one', 0.4),                         -- too unsure
           pg_temp.note('gossip', s2, b, b, 'A kind of note that does not exist', 0.9),
           pg_temp.note('task_update', s2, b, b, 'A task that is not followed in this group', 0.9, '', gen_random_uuid()::text, 'done'),
           pg_temp.note('task', s1, sa, b, 'The same task a second time', 0.9)),
         '{"model": "claude-haiku-5-5", "input_tokens": 900, "output_tokens": 300, "cost_usd": 0.00024, "ms": 2100, "steps": 1}', NULL);
  PERFORM pg_temp.expect((f->>'saved') = '3' AND (SELECT count(*) FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g')) = 3,
                         'three good notes are kept; seven bad ones (wrong message, stranger, unsure, unknown kind, unknown task, duplicate) are dropped');
  SELECT * INTO r FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g') AND s.kind = 'task';
  PERFORM pg_temp.expect(r.status = 'new' AND r.by_employee = pg_temp.id('sa') AND r.for_employee = pg_temp.id('b')
                         AND r.due = current_date + 1 AND r.summary LIKE 'Send the revised BOQ%',
                         'a task note says who asked, who must do it, what, and by when');
  PERFORM pg_temp.expect((SELECT s.status FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g') AND s.kind = 'question') = 'waiting',
                         'a question waits a day before it counts as unanswered');
  SELECT * INTO rd FROM chat.ai_reads WHERE conversation_id = pg_temp.v('g');
  SELECT * INTO l FROM chat.ai_log WHERE id = (jb->>'log_id')::bigint;
  PERFORM pg_temp.expect(rd.last_seq = s3 AND rd.claimed_at IS NULL AND rd.memory LIKE 'BOQ for the site%' AND rd.memory_at IS NOT NULL
                         AND l.status = 'done' AND l.cost_usd = 0.00024 AND l.job = 'reader',
                         'the group is marked as read up to the last message, its few lines of memory are kept, and the cost is logged');
  f := chat._ai_reader_finish((jb->>'log_id')::bigint, pg_temp.v('g'), (jb->>'upto')::bigint, 'x',
         jsonb_build_array(pg_temp.note('promise', s3, a, a, 'Late answer', 0.9)), '{}', NULL);
  PERFORM pg_temp.expect((f->>'stale') = 'true' AND (SELECT count(*) FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g')) = 3,
                         'an answer that arrives twice, or late, is not taken');
END $$;

-- 4. News about a followed task; a message that is already a task -----------------------------
DO $$
DECLARE jb jsonb; f jsonb; t uuid; s4 bigint; s5 bigint; r chat.ai_suggestions;
BEGIN
  INSERT INTO public.del_tasks (title, role_group, assigned_to, assigned_by, task_date)
  VALUES ('T: send revised BOQ', 'ai', pg_temp.uid('b'), pg_temp.uid('sa'), current_date + 1) RETURNING id INTO t;
  INSERT INTO chat.tasks (task_id, conversation_id, status) VALUES (t, pg_temp.v('g'), 'assigned');
  s4 := pg_temp.say('b', 'BOQ bhej diya sir, client ko mail kar diya');
  s5 := pg_temp.say('sa', 'A, also share the site photos today', jsonb_build_object('task', jsonb_build_object('id', gen_random_uuid(), 'to', pg_temp.id('a'))));
  jb := pg_temp.job();
  PERFORM pg_temp.expect(jsonb_array_length(jb->'tasks') = 1 AND jb #>> '{tasks,0,task_id}' = t::text AND jb #>> '{tasks,0,for}' = pg_temp.id('b')::text
                         AND jb #>> '{messages,1,has_task}' = 'true' AND jb->>'memory' LIKE 'BOQ for the site%',
                         'the reader is told the open tasks of the group, which messages are already tasks, and its own earlier memory');
  f := chat._ai_reader_finish((jb->>'log_id')::bigint, pg_temp.v('g'), (jb->>'upto')::bigint, '',
         jsonb_build_array(
           pg_temp.note('task_update', s4, pg_temp.id('b')::text, pg_temp.id('b')::text, 'B says the BOQ was sent to the client', 0.9, '', t::text, 'done'),
           pg_temp.note('task', s5, pg_temp.id('sa')::text, pg_temp.id('a')::text, 'Share the site photos', 0.9)),
         '{"cost_usd": 0.0002}', NULL);
  SELECT * INTO r FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g') AND s.kind = 'task_update';
  PERFORM pg_temp.expect((f->>'saved') = '1' AND r.task_id = t AND r.new_state = 'done',
                         'news about a followed task is noted; a message that is already a task is not suggested again');
  PERFORM pg_temp.expect((SELECT a.memory FROM chat.ai_reads a WHERE a.conversation_id = pg_temp.v('g')) LIKE 'BOQ for the site%',
                         'an empty memory from the AI does not wipe what was kept');
  PERFORM pg_temp.expect((SELECT d.status FROM public.del_tasks d WHERE d.id = t) = 'assigned',
                         'the AI only notes: the task itself is not changed');
END $$;

-- 5. Unanswered questions ----------------------------------------------------------------------
DO $$
DECLARE j jsonb; jb jsonb; f jsonb; s6 bigint; s7 bigint;
BEGIN
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((SELECT s.status FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g') AND s.kind = 'question') IS NULL,
                         'a question is dropped once the person asked has written in the group');   -- B wrote "BOQ bhej diya"
  s6 := pg_temp.say('b', 'A, did the tiles reach the site?');
  jb := pg_temp.job();
  f := chat._ai_reader_finish((jb->>'log_id')::bigint, pg_temp.v('g'), (jb->>'upto')::bigint, '',
         jsonb_build_array(pg_temp.note('question', s6, pg_temp.id('b')::text, pg_temp.id('a')::text, 'Did the tiles reach the site', 0.9)), '{}', NULL);
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((SELECT s.status FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g') AND s.kind = 'question') = 'waiting',
                         'a fresh question is not shown yet');
  UPDATE chat.ai_suggestions SET created_at = now() - interval '25 hours' WHERE conversation_id = pg_temp.v('g') AND kind = 'question';
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((j->>'unanswered') = '1'
                         AND (SELECT s.status FROM chat.ai_suggestions s WHERE s.conversation_id = pg_temp.v('g') AND s.kind = 'unanswered') = 'new',
                         'after a day with no word from the person asked, it is noted as unanswered');
END $$;

-- 6. When the AI fails ------------------------------------------------------------------------
DO $$
DECLARE jb jsonb; f jsonb; s bigint; before bigint; i int;
BEGIN
  s := pg_temp.say('a', 'One more message');
  SELECT a.last_seq INTO before FROM chat.ai_reads a WHERE a.conversation_id = pg_temp.v('g');
  FOR i IN 1..3 LOOP
    jb := pg_temp.job();
    PERFORM pg_temp.expect(jb IS NOT NULL, 'try ' || i || ': the group is handed out');
    f := chat._ai_reader_finish((jb->>'log_id')::bigint, pg_temp.v('g'), (jb->>'upto')::bigint, NULL, '[]', '{"cost_usd": 0.0001}', 'the AI service is busy');
    IF i < 3 THEN
      PERFORM pg_temp.expect((SELECT a.last_seq FROM chat.ai_reads a WHERE a.conversation_id = pg_temp.v('g')) = before AND pg_temp.job() IS NULL,
                             'after a failure the messages stay unread and are not retried at once');
      UPDATE chat.ai_reads SET claimed_at = now() - interval '11 minutes' WHERE conversation_id = pg_temp.v('g');
    END IF;
  END LOOP;
  PERFORM pg_temp.expect((SELECT a.last_seq FROM chat.ai_reads a WHERE a.conversation_id = pg_temp.v('g')) = s
                         AND (SELECT count(*) FROM chat.ai_log l WHERE l.job = 'reader' AND l.conversation_id = pg_temp.v('g') AND l.status = 'failed') = 3,
                         'after three failures the reader moves on, so one bad batch cannot cost money for ever');
END $$;

-- 7. Who sees the notes -----------------------------------------------------------------------
DO $$
DECLARE j jsonb; v_id bigint;
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused('SELECT chat.admin_ai_reader()', 'an ordinary member cannot see the AI''s notes');
  PERFORM pg_temp.act('sa');
  j := chat.admin_ai_reader();
  PERFORM pg_temp.expect((j->>'reviewer') = 'true' AND jsonb_array_length(j->'notes') = 4 AND (j #>> '{counts,new}')::int >= 4
                         AND j #>> '{notes,0,chat}' = 'T: site team'
                         AND EXISTS (SELECT 1 FROM jsonb_array_elements(j->'notes') n
                                      WHERE n.value->>'kind' = 'task' AND n.value->>'said' LIKE 'B, please send the revised BOQ%'
                                        AND length(n.value->>'for_name') > 1 AND length(n.value->>'said_by') > 1)
                         AND (j #>> '{month,reads}')::int >= 6,
                         'a superadmin on the silent-test list sees the notes with the words they came from');
  PERFORM pg_temp.expect(NOT (j->'notes' @> '[{"kind": "question"}]'::jsonb), 'a question still inside its day is not shown');
  SELECT (n.value->>'id')::bigint INTO v_id FROM jsonb_array_elements(j->'notes') n WHERE n.value->>'kind' = 'task';
  PERFORM chat.ai_note_mark(v_id, 'right');
  PERFORM pg_temp.refused(format('SELECT chat.ai_note_mark(%s, %L)', v_id, 'maybe'), 'a note is marked right or wrong, nothing else');
  j := chat.admin_ai_reader();
  PERFORM pg_temp.expect((j #>> '{counts,right}')::int >= 1, 'marking a note right is counted');
  PERFORM pg_temp.root();

  -- a superadmin who is not on the list
  UPDATE chat.settings SET value = jsonb_set(value, '{show_to}', '[]') WHERE key = 'ai_reader';
  PERFORM pg_temp.act('sa');
  j := chat.admin_ai_reader();
  PERFORM pg_temp.expect((j->>'reviewer') = 'false' AND jsonb_array_length(j->'notes') = 0 AND (j #>> '{counts,right}')::int >= 1,
                         'a superadmin who is not on the list sees the numbers but not the notes');
  PERFORM pg_temp.refused(format('SELECT chat.ai_note_mark(%s, %L)', v_id, 'wrong'), 'and cannot mark them');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('ai_reader', '{"model": "gpt-4"}')$q$, 'an unknown model is refused');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('ai_reader', '{"digest_at": "evening"}')$q$, 'a time that is not a time is refused');
  PERFORM pg_temp.root();
  UPDATE chat.settings SET value = jsonb_set(value, '{show_to}', jsonb_build_array(current_setting('t.sa'))) WHERE key = 'ai_reader';
END $$;

-- 8. The daily lines ---------------------------------------------------------------------------
DO $$
DECLARE
  v_day date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  n int; msg chat.messages;
BEGIN
  -- keep other groups' real memories out of this check
  UPDATE chat.ai_reads SET memory_at = NULL WHERE conversation_id <> pg_temp.v('g');
  DELETE FROM chat.ai_log WHERE job = 'summary' AND question = v_day::text;
  n := chat._ai_reader_digest((v_day + time '18:10') AT TIME ZONE 'Asia/Kolkata');
  PERFORM pg_temp.expect(n = 0, 'the daily lines are not sent before their time');
  n := chat._ai_reader_digest((v_day + time '18:35') AT TIME ZONE 'Asia/Kolkata');
  SELECT m.* INTO msg FROM chat.messages m
    JOIN chat.conversations c ON c.id = m.conversation_id AND c.origin = 'bot' AND c.origin_key = pg_temp.id('sa')::text
   ORDER BY m.seq DESC LIMIT 1;
  PERFORM pg_temp.expect(n = 1 AND msg.bot_name = 'Hagerstone AI' AND msg.body LIKE 'Groups today%' AND msg.body LIKE '%T: site team%'
                         AND msg.body LIKE '%BOQ for the site%' AND msg.body LIKE '%follow-up notes are waiting%',
                         'at 18:30 the reviewer gets the day''s lines for each active group in the alerts chat');
  n := chat._ai_reader_digest((v_day + time '18:40') AT TIME ZONE 'Asia/Kolkata');
  PERFORM pg_temp.expect(n = 0, 'only once a day');
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM chat.messages m JOIN chat.conversations c ON c.id = m.conversation_id
                                      WHERE c.origin = 'bot' AND c.origin_key IN (pg_temp.id('a')::text, pg_temp.id('b')::text)
                                        AND m.bot_name = 'Hagerstone AI'),
                         'staff get nothing from the reader: it is a silent test');
END $$;

-- 8b. Reading only chosen groups ---------------------------------------------------------------
DO $$
DECLARE j jsonb; s bigint; other uuid;
BEGIN
  INSERT INTO chat.conversations (type, title, origin, created_by) VALUES ('group', 'T: other team', 'manual', pg_temp.id('sa')) RETURNING id INTO other;
  s := pg_temp.say('a', 'A message while only another group is chosen');
  UPDATE chat.settings SET value = jsonb_set(value, '{only_groups}', jsonb_build_array(other)) WHERE key = 'ai_reader';
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((j->>'called') = 'false' AND pg_temp.job() IS NULL, 'when only chosen groups are read, another group is left alone');
  UPDATE chat.settings SET value = jsonb_set(value, '{only_groups}', jsonb_build_array(other, pg_temp.v('g'))) WHERE key = 'ai_reader';
  PERFORM pg_temp.act('sa');
  j := chat.admin_ai_reader();
  PERFORM pg_temp.expect((j->>'groups') = '2' AND j->'group_list' @> jsonb_build_array(jsonb_build_object('title', 'T: other team')),
                         'the admin screen counts the chosen groups and lists every group to choose from');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('ai_reader', '{"only_groups": ["the site group"]}')$q$, 'a group that is not an id is refused');
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect(pg_temp.job() IS NOT NULL, 'a chosen group is read');
  UPDATE chat.ai_reads SET last_seq = claimed_seq, claimed_at = NULL, claimed_seq = NULL WHERE conversation_id = pg_temp.v('g');
  UPDATE chat.settings SET value = value - 'only_groups' WHERE key = 'ai_reader';
END $$;

-- 9. The monthly limit stops the reader too -----------------------------------------------------
DO $$
DECLARE j jsonb; s bigint;
BEGIN
  s := pg_temp.say('a', 'A message after the money ran out');
  UPDATE chat.settings SET value = jsonb_set(value, '{monthly_limit_usd}', '0') WHERE key = 'ai';
  j := chat._ai_reader_tick();
  PERFORM pg_temp.expect((j->>'called') = 'false' AND jsonb_array_length(chat._ai_reader_claim(10)) = 0,
                         'past the monthly limit no group is read');
END $$;

ROLLBACK;
