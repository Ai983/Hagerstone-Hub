-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 94: tests of the lock ("only chosen people")
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing is kept and the
-- live lock is not changed. Safe on the live server.
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -q -f chat_94_access_tests.sql
-- Every check prints "ok: …". Any failure stops the run with "TEST FAILED".
--
-- Actors (borrowed, untouched because of the rollback): a superadmin, a member
-- who is put on the list ("in") and a member who is not ("out").

BEGIN;

DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['in','out'];
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
            ORDER BY e.created_at LIMIT 2 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 2 OR current_setting('t.sa', true) IS NULL THEN RAISE EXCEPTION 'TEST SETUP: need a superadmin and two members'; END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;

-- Lock on, with the superadmin and one member on the list.
INSERT INTO chat.settings (key, value) VALUES ('access', '"pilot"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
INSERT INTO chat.settings (key, value)
VALUES ('pilot_employees', jsonb_build_array(current_setting('t.sa'), current_setting('t.in')))
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
UPDATE chat.settings SET value = 'true' WHERE key = 'location_enabled';

-- 1. A person on the list gets in ---------------------------------------------------
SELECT pg_temp.act('in');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.access();
  IF j <> '{"chat": true, "setup": false, "location": true}'::jsonb THEN RAISE EXCEPTION 'TEST FAILED: listed person access = %', j; END IF;
  IF chat.me() IS DISTINCT FROM current_setting('t.in')::uuid THEN RAISE EXCEPTION 'TEST FAILED: listed person not recognised'; END IF;
  PERFORM chat.bootstrap();
  PERFORM chat.list_conversations();
  RAISE NOTICE 'ok: a person on the list is told chat and location are on, and chat opens';
END $$;

-- 2. A person not on the list is kept out everywhere -----------------------------------
SELECT pg_temp.act('out');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.access();
  IF j <> '{"chat": false, "setup": false, "location": false}'::jsonb THEN RAISE EXCEPTION 'TEST FAILED: unlisted person access = %', j; END IF;
  IF chat.me() IS NOT NULL THEN RAISE EXCEPTION 'TEST FAILED: unlisted person recognised by chat'; END IF;
  RAISE NOTICE 'ok: a person not on the list is told chat and location are off (no error shown to them)';
END $$;
DO $$ BEGIN
  PERFORM chat.bootstrap();
  RAISE EXCEPTION 'TEST FAILED: unlisted person opened chat';
EXCEPTION WHEN insufficient_privilege THEN
  IF SQLERRM <> 'chat: chat is not switched on for you yet' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: unlisted person cannot open chat, and is told why';
END $$;
DO $$ BEGIN
  PERFORM chat.list_conversations();
  RAISE EXCEPTION 'TEST FAILED: unlisted person listed chats';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: unlisted person cannot list chats'; END $$;
DO $$ BEGIN
  PERFORM chat.directory();
  RAISE EXCEPTION 'TEST FAILED: unlisted person read the staff directory';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: unlisted person cannot read the chat directory'; END $$;
DO $$ BEGIN
  PERFORM chat.start_dm(current_setting('t.in')::uuid);
  RAISE EXCEPTION 'TEST FAILED: unlisted person started a chat';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: unlisted person cannot start a chat'; END $$;
DO $$ BEGIN
  PERFORM chat.register_push('https://example.invalid/x', 'k', 'a', 'test');
  RAISE EXCEPTION 'TEST FAILED: unlisted person registered a device';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: unlisted person cannot register a device for notifications';
          WHEN undefined_function THEN RAISE EXCEPTION 'TEST SETUP: register_push has other inputs'; END $$;

-- A chat the unlisted person is a member of (made by the listed person) stays closed to them.
SELECT pg_temp.act('in');
DO $$
DECLARE v_dm uuid;
BEGIN
  v_dm := chat.start_dm(current_setting('t.out')::uuid);
  PERFORM chat.send_message(gen_random_uuid(), v_dm, 'text', 'hello from inside the pilot');
  PERFORM set_config('t.dm', v_dm::text, false);
END $$;
SELECT pg_temp.act('out');
DO $$ BEGIN
  PERFORM chat.get_messages(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: unlisted person read a chat they are a member of';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: unlisted person cannot read even a chat they are a member of'; END $$;
DO $$ BEGIN
  IF chat.rt_can_join('chat:conv:' || current_setting('t.dm')) THEN
    RAISE EXCEPTION 'TEST FAILED: unlisted person may join the live channel of a chat';
  END IF;
  IF chat.media_can_read(current_setting('t.dm') || '/' || gen_random_uuid()::text || '/x.jpg') THEN
    RAISE EXCEPTION 'TEST FAILED: unlisted person may open a chat file';
  END IF;
  RAISE NOTICE 'ok: unlisted person cannot join a live channel or open a chat file';
END $$;
RESET ROLE;
DO $$ BEGIN
  IF chat._allowed(current_setting('t.out')::uuid) OR NOT chat._allowed(current_setting('t.in')::uuid) OR chat._allowed(NULL) THEN
    RAISE EXCEPTION 'TEST FAILED: _allowed gives the wrong answer';
  END IF;
  RAISE NOTICE 'ok: the server-side check used by location and the WhatsApp nudge agrees';
END $$;

-- 3. Only a superadmin changes the lock, and cannot lock themselves out ------------------
SELECT pg_temp.act('in');
DO $$ BEGIN
  PERFORM chat.set_setting('access', '"everyone"');
  RAISE EXCEPTION 'TEST FAILED: a member opened the lock';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: a member cannot change the lock'; END $$;
SELECT pg_temp.act('sa');
DO $$ BEGIN
  PERFORM chat.set_setting('pilot_employees', jsonb_build_array(current_setting('t.in')));
  RAISE EXCEPTION 'TEST FAILED: superadmin removed themselves from the list';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: a superadmin cannot lock themselves out'; END $$;
DO $$ BEGIN
  PERFORM chat.set_setting('access', '"sometimes"');
  RAISE EXCEPTION 'TEST FAILED: a made-up access value was accepted';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: only "everyone" or "pilot" is accepted'; END $$;
DO $$ BEGIN
  PERFORM chat.set_setting('pilot_employees', jsonb_build_array(current_setting('t.sa'), gen_random_uuid()::text));
  RAISE EXCEPTION 'TEST FAILED: an unknown person was accepted on the list';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: the list only accepts real employees'; END $$;
DO $$ BEGIN
  PERFORM chat.set_setting('pilot_employees', '"everyone"');
  RAISE EXCEPTION 'TEST FAILED: a list that is not a list was accepted';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: the list must be a list'; END $$;

-- 4. Adding a person lets them in; opening the lock lets everyone in ------------------------
DO $$ BEGIN
  PERFORM chat.set_setting('pilot_employees',
            jsonb_build_array(current_setting('t.sa'), current_setting('t.in'), current_setting('t.out')));
END $$;
SELECT pg_temp.act('out');
DO $$ BEGIN
  IF chat.access() <> '{"chat": true, "setup": false, "location": true}'::jsonb THEN RAISE EXCEPTION 'TEST FAILED: added person still locked out'; END IF;
  IF jsonb_array_length(chat.get_messages(current_setting('t.dm')::uuid)) <> 1 THEN
    RAISE EXCEPTION 'TEST FAILED: added person does not see the earlier message';
  END IF;
  RAISE NOTICE 'ok: a person added to the list gets in and finds the messages sent to them earlier';
END $$;
SELECT pg_temp.act('sa');
DO $$ BEGIN
  PERFORM chat.set_setting('pilot_employees', jsonb_build_array(current_setting('t.sa')));
  PERFORM chat.set_setting('access', '"everyone"');
END $$;
SELECT pg_temp.act('out');
DO $$ BEGIN
  IF NOT (chat.access()->>'chat')::boolean THEN RAISE EXCEPTION 'TEST FAILED: "everyone" did not open the lock'; END IF;
  RAISE NOTICE 'ok: "everyone" opens chat for all active staff';
END $$;

-- 5. Location follows its own switch too; a missing setting means locked ----------------------
RESET ROLE;
UPDATE chat.settings SET value = 'false' WHERE key = 'location_enabled';
SELECT pg_temp.act('out');
DO $$ BEGIN
  IF chat.access() <> '{"chat": true, "setup": false, "location": false}'::jsonb THEN RAISE EXCEPTION 'TEST FAILED: location switch ignored: %', chat.access(); END IF;
  RAISE NOTICE 'ok: with location switched off nobody is asked for location';
END $$;
RESET ROLE;
DELETE FROM chat.settings WHERE key = 'access';
SELECT pg_temp.act('out');
DO $$ BEGIN
  IF (chat.access()->>'chat')::boolean THEN RAISE EXCEPTION 'TEST FAILED: a missing setting opened chat'; END IF;
  RAISE NOTICE 'ok: if the setting is missing, chat stays locked (safe by default)';
END $$;
SELECT pg_temp.act('sa');
DO $$ BEGIN
  IF NOT (chat.access()->>'chat')::boolean THEN RAISE EXCEPTION 'TEST FAILED: listed superadmin locked out'; END IF;
  RAISE NOTICE 'ok: the people on the list keep working';
END $$;

-- 6. Nobody without a login can ask ------------------------------------------------------------
RESET ROLE;
DO $$ BEGIN
  IF has_function_privilege('anon', 'chat.access()', 'EXECUTE') OR has_function_privilege('authenticated', 'chat._allowed(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST FAILED: wrong permissions on the lock functions';
  END IF;
  IF NOT has_function_privilege('authenticated', 'chat.access()', 'EXECUTE') THEN
    RAISE EXCEPTION 'TEST FAILED: signed-in people cannot ask whether chat is on for them';
  END IF;
  RAISE NOTICE 'ok: only signed-in people can ask, and the inner check is not callable from a browser';
END $$;

SELECT 'ALL ACCESS TESTS PASSED' AS result;
ROLLBACK;
