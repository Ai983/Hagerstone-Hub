-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 93: Hagerstone AI (the rules around it, not the AI itself)
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept,
-- no message, notification or call leaves the database. Safe on the live server.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_93_ai_tests.sql
-- Every check prints "ok: …"; a failure stops with "TEST FAILED".
--
-- The read-only door (chat._ai_sql) is tested LAST: once it has run, the
-- transaction is read-only until it ends.

BEGIN;
SET CONSTRAINTS ALL IMMEDIATE;   -- the "a question arrived" trigger normally waits for COMMIT

UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';
UPDATE chat.settings SET value = '"on"' WHERE key = 'mode';
UPDATE chat.settings SET value = 'false' WHERE key = 'ai_enabled';
UPDATE chat.settings SET value = '{"agent_model": "claude-opus-5-6", "effort": "high", "people": [], "monthly_limit_usd": 50, "per_hour": 30, "max_steps": 14, "stt_model": "gpt-4o-transcribe"}'
 WHERE key = 'ai';
-- the month's real spending must not decide these tests
UPDATE chat.ai_log SET cost_usd = 0;

DO $$
DECLARE r record;
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin'
     AND NOT EXISTS (SELECT 1 FROM chat.conversations c WHERE c.origin = 'bot' AND c.origin_key = 'ai:' || e.id::text)
   ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
     AND (SELECT count(*) FROM public.employees x WHERE x.auth_user_id = e.auth_user_id) = 1
   ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.a', r.id::text, false), set_config('t.a_uid', r.auth_user_id::text, false);
  IF current_setting('t.sa', true) IS NULL OR current_setting('t.a', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need a superadmin without an AI chat and a member';
  END IF;
END $$;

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
CREATE FUNCTION pg_temp.v(k text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || k)::uuid $$;
CREATE FUNCTION pg_temp.keep(k text, val uuid) RETURNS void LANGUAGE sql AS $$ SELECT set_config('t.' || k, val::text, false); $$;
-- the newest message in the superadmin's AI chat
CREATE FUNCTION pg_temp.last() RETURNS chat.messages LANGUAGE sql AS $$
  SELECT m.* FROM chat.messages m WHERE m.conversation_id = pg_temp.v('conv') ORDER BY m.seq DESC LIMIT 1
$$;
-- calls waiting to go out to the AI server function
CREATE FUNCTION pg_temp.calls() RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM net.http_request_queue q WHERE q.url LIKE '%/chat-ai'
$$;
-- the superadmin asks a question; returns the message id
CREATE FUNCTION pg_temp.say(txt text, extra jsonb DEFAULT NULL) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.act('sa');
  PERFORM chat.send_message(v, pg_temp.v('conv'), 'text', txt, NULL, NULL, false, NULL, false, extra, now());
  PERFORM pg_temp.root();
  RETURN v;
END $$;

-- 1. Off means off ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM pg_temp.act('sa');
  PERFORM pg_temp.expect((chat.ai_status() ->> 'allowed') = 'false', 'while the AI is switched off, nobody has it');
  PERFORM pg_temp.refused('SELECT chat.ai_open()', 'the AI chat cannot be opened while it is switched off');
  PERFORM pg_temp.root();
END $$;
UPDATE chat.settings SET value = 'true' WHERE key = 'ai_enabled';

-- 2. Who has it ------------------------------------------------------------------------------
DO $$
DECLARE c uuid; c2 uuid; conv chat.conversations; msg chat.messages;
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect((chat.ai_status() ->> 'allowed') = 'false', 'an ordinary member does not have the AI');
  PERFORM pg_temp.refused('SELECT chat.ai_open()', 'an ordinary member cannot open an AI chat');
  PERFORM pg_temp.refused('SELECT chat.admin_ai()', 'an ordinary member cannot see the AI settings and questions');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select 1 as x')$q$, 'a signed-in person cannot use the AI''s database door directly');
  PERFORM pg_temp.refused($q$SELECT chat._ai_context(gen_random_uuid())$q$, 'a signed-in person cannot call the AI''s inner functions');

  PERFORM pg_temp.act('sa');
  PERFORM pg_temp.expect((chat.ai_status() ->> 'allowed') = 'true', 'a superadmin has the AI once it is switched on');
  c := chat.ai_open();
  c2 := chat.ai_open();
  PERFORM pg_temp.root();
  PERFORM pg_temp.keep('conv', c);
  SELECT * INTO conv FROM chat.conversations WHERE id = c;
  PERFORM pg_temp.expect(c = c2 AND conv.origin = 'bot' AND conv.origin_key = 'ai:' || pg_temp.id('sa')::text
                         AND conv.title = 'Hagerstone AI' AND NOT conv.only_admins_post,
                         'the superadmin gets one private chat called Hagerstone AI, and may write in it');
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.members m WHERE m.conversation_id = c AND m.left_at IS NULL) = 1,
                         'only that person is in it');
  msg := pg_temp.last();
  PERFORM pg_temp.expect(msg.bot_name = 'Hagerstone AI' AND msg.body LIKE 'Hello.%'
                         AND (SELECT count(*) FROM chat.messages m WHERE m.conversation_id = c) = 1,
                         'it opens with one welcome message, not one each time it is opened');
  PERFORM pg_temp.expect((SELECT chat._bot_chat(pg_temp.id('sa'))) <> c, 'the alerts chat (Hagerstone Bot) stays a separate chat');
END $$;

-- a named person who is not a superadmin
UPDATE chat.settings SET value = jsonb_set(value, '{people}', jsonb_build_array(current_setting('t.a'))) WHERE key = 'ai';
DO $$
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect((chat.ai_status() ->> 'allowed') = 'true', 'a person a superadmin has named gets the AI too');
  PERFORM pg_temp.root();
END $$;
UPDATE chat.settings SET value = jsonb_set(value, '{people}', '[]') WHERE key = 'ai';

-- 3. A question goes to the AI once ----------------------------------------------------------
DO $$
DECLARE q uuid; n0 int := pg_temp.calls(); j jsonb; j2 jsonb; msg chat.messages; l chat.ai_log; f jsonb;
BEGIN
  q := pg_temp.say('How many people punched in today?', '{"ai": {"checks": 9}, "heard": "fake", "suggest": 1}');
  PERFORM pg_temp.keep('q1', q);
  PERFORM pg_temp.expect(pg_temp.calls() = n0 + 1, 'a question in the AI chat calls the AI once');
  SELECT * INTO msg FROM chat.messages WHERE id = q;
  PERFORM pg_temp.expect(NOT (msg.meta ? 'ai') AND NOT (msg.meta ? 'heard') AND NOT (msg.meta ? 'suggest'),
                         'a person cannot put the AI''s own marks on a message');

  j := chat._ai_context(q);
  PERFORM pg_temp.expect((j->>'ok') = 'true' AND j #>> '{person,id}' = pg_temp.id('sa')::text
                         AND j->>'text' = 'How many people punched in today?' AND j->>'kind' = 'text'
                         AND j #>> '{config,agent_model}' = 'claude-opus-5-6' AND j #>> '{now,date}' ~ '^\d{4}-\d\d-\d\d$',
                         'the AI is told who asked, what, and today''s date in India');
  PERFORM pg_temp.expect(jsonb_array_length(j->'history') = 0 AND NOT (j->'config' ? 'people'),
                         'the welcome message is not passed on as conversation');
  j2 := chat._ai_context(q);
  PERFORM pg_temp.expect((j2->>'ok') = 'false', 'the same question cannot be taken twice');

  f := chat._ai_finish((j->>'log_id')::bigint, true, 'Answer: 42 people punched in today.', NULL,
         '{"model": "claude-opus-5-6", "input_tokens": 1000, "output_tokens": 200, "cache_read_tokens": 0, "cache_write_tokens": 0, "cost_usd": 0.008, "ms": 4200, "steps": 3}',
         '[{"tool": "run_sql", "sql": "select count(*) from hr.attendance", "rows": 1, "ms": 12}]', NULL);
  msg := pg_temp.last();
  SELECT * INTO l FROM chat.ai_log WHERE id = (j->>'log_id')::bigint;
  PERFORM pg_temp.expect((f->>'posted') = 'true' AND msg.sender_id IS NULL AND msg.bot_name = 'Hagerstone AI'
                         AND msg.body = 'Answer: 42 people punched in today.'
                         AND msg.meta #>> '{ai,reply_to}' = q::text AND msg.meta #>> '{ai,checks}' = '1',
                         'the answer arrives in the chat from Hagerstone AI, linked to the question');
  PERFORM pg_temp.expect(l.status = 'done' AND l.cost_usd = 0.008 AND l.steps = 3 AND l.employee_id = pg_temp.id('sa')
                         AND jsonb_array_length(l.queries) = 1 AND l.answer LIKE 'Answer: 42%',
                         'the question, its cost and its queries are written to the log');
  f := chat._ai_finish((j->>'log_id')::bigint, true, 'Again', NULL, '{}', '[]', NULL);
  PERFORM pg_temp.expect((f->>'posted') = 'false' AND (pg_temp.last()).body LIKE 'Answer: 42%', 'an answer is posted once only');
END $$;

-- 4. The next question carries the conversation ----------------------------------------------
DO $$
DECLARE q uuid; j jsonb; f jsonb; msg chat.messages;
BEGIN
  q := pg_temp.say('And yesterday?');
  j := chat._ai_context(q);
  PERFORM pg_temp.expect(jsonb_array_length(j->'history') = 2 AND j #>> '{history,0,from}' = 'person'
                         AND j #>> '{history,1,from}' = 'ai' AND j #>> '{history,1,text}' LIKE 'Answer: 42%',
                         'a follow-up question carries the earlier question and answer');
  -- a voice note: what was heard is kept on the question and shown in the answer
  f := chat._ai_finish((j->>'log_id')::bigint, false, NULL, 'kal kitne log aaye', '{"cost_usd": 0.001}', '[]', 'the AI service is busy');
  msg := pg_temp.last();
  PERFORM pg_temp.expect(msg.body LIKE 'Sorry, I could not answer%' AND msg.meta #>> '{ai,failed}' = 'true'
                         AND msg.meta #>> '{ai,heard}' = 'kal kitne log aaye'
                         AND (SELECT m.meta->>'heard' FROM chat.messages m WHERE m.id = q) = 'kal kitne log aaye'
                         AND (SELECT l.status FROM chat.ai_log l WHERE l.message_id = q) = 'failed',
                         'when the AI fails the person is told so, and the failure is logged');
END $$;

-- 5. Limits ----------------------------------------------------------------------------------
DO $$
DECLARE q uuid; j jsonb; n int;
BEGIN
  UPDATE chat.settings SET value = jsonb_set(value, '{monthly_limit_usd}', '0.005') WHERE key = 'ai';
  q := pg_temp.say('One more?');
  j := chat._ai_context(q);
  PERFORM pg_temp.expect((j->>'ok') = 'false' AND (pg_temp.last()).body LIKE 'The AI has reached this month''s spending limit%',
                         'past the monthly limit the AI stops and says why');
  UPDATE chat.settings SET value = jsonb_set(jsonb_set(value, '{monthly_limit_usd}', '50'), '{per_hour}', '2') WHERE key = 'ai';
  q := pg_temp.say('And one more?');
  j := chat._ai_context(q);
  PERFORM pg_temp.expect((j->>'ok') = 'false' AND (pg_temp.last()).body LIKE 'That is a lot of questions%',
                         'too many questions in an hour are held back');
  UPDATE chat.settings SET value = jsonb_set(value, '{per_hour}', '30') WHERE key = 'ai';
END $$;

-- 6. Switched off again, and the safety net --------------------------------------------------
DO $$
DECLARE q uuid; n0 int; j jsonb; v_log bigint;
BEGIN
  UPDATE chat.settings SET value = 'false' WHERE key = 'ai_enabled';
  n0 := pg_temp.calls();
  q := pg_temp.say('Anyone there?');
  PERFORM pg_temp.expect(pg_temp.calls() = n0 AND (pg_temp.last()).body = 'Hagerstone AI is switched off right now.',
                         'switched off: the question costs nothing and the person is told');
  UPDATE chat.settings SET value = 'true' WHERE key = 'ai_enabled';

  -- an ordinary chat never calls the AI
  n0 := pg_temp.calls();
  PERFORM chat._bot_post(pg_temp.id('sa'), NULL, 'An alert');
  PERFORM pg_temp.expect(pg_temp.calls() = n0, 'bot alerts and other chats never call the AI');

  q := pg_temp.say('Stuck question');
  j := chat._ai_context(q);
  v_log := (j->>'log_id')::bigint;
  UPDATE chat.ai_log SET started_at = now() - interval '6 minutes' WHERE id = v_log;
  j := chat._ai_tick();
  PERFORM pg_temp.expect((j->>'closed')::int >= 1 AND (SELECT l.status FROM chat.ai_log l WHERE l.id = v_log) = 'failed'
                         AND (pg_temp.last()).body LIKE 'Sorry, I could not answer that just now%',
                         'a question with no answer after 5 minutes gets an apology instead of silence');
END $$;

-- 7. Settings and the admin screen -----------------------------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  PERFORM pg_temp.act('sa');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('ai', '{"agent_model": "gpt-4"}')$q$, 'an unknown model is refused');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('ai', '{"monthly_limit_usd": "lots"}')$q$, 'a limit that is not a number is refused');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('ai_enabled', '"yes"')$q$, 'the switch is on or off only');
  PERFORM chat.set_setting('ai', '{"agent_model": "claude-sonnet-5-6", "effort": "medium", "people": [], "monthly_limit_usd": 25, "per_hour": 20}');
  j := chat.admin_ai();
  PERFORM pg_temp.expect(j #>> '{config,agent_model}' = 'claude-sonnet-5-6' AND j #>> '{config,max_steps}' = '14'
                         AND (j #>> '{month,questions}')::int >= 5 AND (j #>> '{month,spent_usd}')::numeric >= 0.008
                         AND jsonb_array_length(j->'recent') >= 5 AND j #>> '{recent,0,question}' = 'Stuck question'
                         AND jsonb_array_length(j->'superadmins') >= 1,
                         'the admin screen shows the settings, this month''s spending and the latest questions');
  PERFORM pg_temp.root();
END $$;

-- 8. What the AI is told about the database --------------------------------------------------
DO $$
DECLARE t text := chat._ai_tables(); d jsonb; p jsonb; b jsonb;
BEGIN
  PERFORM pg_temp.expect(t LIKE '%hr: %attendance%' AND t LIKE 'public: %employees%' AND t LIKE '%cps: %cps_purchase_orders%'
                         AND t NOT LIKE '%chat: %' AND t NOT LIKE '%auth: %' AND t !~ 'token',
                         'the table list covers the company''s systems and leaves out chat, logins and token tables');
  d := chat._ai_describe(ARRAY['hr.employees', 'HR.Attendance', 'auth.users', 'chat.messages', 'public.nope']);
  PERFORM pg_temp.expect(d #>> '{hr.employees,columns}' NOT LIKE '%"pin %' AND d #>> '{hr.employees,columns}' LIKE '%name%'
                         AND d #>> '{hr.attendance,columns}' LIKE '%recorded_at timestamp with time zone%'
                         AND d->'auth.users' ? 'error' AND d->'chat.messages' ? 'error' AND d->'public.nope' ? 'error',
                         'a table is described without its PIN column; closed and unknown tables are not described');
  p := chat._ai_find_person((SELECT split_part(e.name, ' ', 1) FROM public.employees e WHERE e.id = pg_temp.id('a')));
  PERFORM pg_temp.expect(jsonb_array_length(p) BETWEEN 1 AND 8 AND p @> jsonb_build_array(jsonb_build_object('public.employees.id', pg_temp.id('a'))),
                         'a person is found by first name, with their ids');
  PERFORM pg_temp.expect(jsonb_array_length(chat._ai_find_person('zzqqxxyy')) = 0, 'an unknown name finds nobody');
  b := chat._ai_brief();
  PERFORM pg_temp.expect(length(b->>'notes') > 500 AND length(b->>'tables') > 2000 AND b ? 'rules', 'the briefing is complete');
END $$;

-- 9. The read-only door: what it refuses ------------------------------------------------------
DO $$
BEGIN
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('delete from hr.holidays')$q$, 'a delete is refused');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select 1; select 2')$q$, 'two statements are refused');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('with w as (insert into hr.holidays (holiday_date, name) values (''2031-01-01'', ''x'') returning 1) select * from w')$q$,
                          'a write hidden inside a SELECT is refused');
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM hr.holidays WHERE holiday_date = '2031-01-01'), 'and nothing was written');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select email, encrypted_password from auth.users')$q$, 'the login table is closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select * from vault.decrypted_secrets')$q$, 'the key vault is closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select rolname from pg_authid')$q$, 'system tables are closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select current_setting(''app.settings.jwt_secret'', true) as s')$q$, 'server settings are closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select body from chat.messages limit 5')$q$, 'chat messages are closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select name, pin from hr.employees')$q$, 'PINs are closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select token from cps.cps_po_approval_tokens')$q$, 'tokens are closed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select query_to_xml(''select 1'', true, true, '''')')$q$, 'a query hidden in a text is refused');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sql('select public.chatbot_exec_sql(''select 1'')')$q$, 'the older query door cannot be used as a side door');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sample('hr.employees', 'pin')$q$, 'the values of a PIN column cannot be listed');
  PERFORM pg_temp.refused($q$SELECT chat._ai_sample('auth.users', 'email')$q$, 'the values of a closed table cannot be listed');
END $$;

-- 10. The read-only door: what it allows (keep this last) --------------------------------------
DO $$
DECLARE j jsonb; n bigint := (SELECT count(*) FROM public.employees WHERE is_active); s jsonb;
BEGIN
  j := chat._ai_sql('select count(*) as n from public.employees where is_active');
  PERFORM pg_temp.expect((j #>> '{rows,0,n}')::bigint = n AND (j->>'count') = '1' AND (j->>'capped') = 'false',
                         'a count through the door matches the database');
  j := chat._ai_sql('select 7 as t, 8 as q, 9 as x');
  PERFORM pg_temp.expect(j #>> '{rows,0,t}' = '7' AND j #>> '{rows,0,q}' = '8' AND j #>> '{rows,0,x}' = '9',
                         'a column with a one-letter name comes back whole');
  j := chat._ai_sql('select * from hr.employees', 5);
  PERFORM pg_temp.expect(jsonb_array_length(j->'rows') = 5 AND (j->>'capped') = 'true'
                         AND NOT (j #> '{rows,0}' ? 'pin') AND j #> '{rows,0}' ? 'full_name',
                         'a "select *" comes back without the PIN, cut at the row limit, and says it was cut');
  j := chat._ai_sql('select to_jsonb(e) as person from hr.employees e limit 2;');
  PERFORM pg_temp.expect(NOT (j #> '{rows,0,person}' ? 'pin') AND j #> '{rows,0,person}' ? 'full_name',
                         'a PIN tucked inside a nested value is removed too');
  s := chat._ai_sample('hr.attendance', 'type');
  PERFORM pg_temp.expect(s @> '[{"value": "check_in"}]', 'the common values of a column can be listed');
  PERFORM pg_temp.refused($q$CREATE TEMP TABLE x_after AS SELECT 1; INSERT INTO hr.holidays (holiday_date, name) VALUES ('2031-01-02', 'x')$q$,
                          'after the door has been used, the transaction cannot write');
END $$;

ROLLBACK;
