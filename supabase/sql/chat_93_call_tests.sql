-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 93: tests of voice calls (chat_12_calls.sql)
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing is kept, nobody's
-- phone rings (the live events and notifications are rolled back with it).
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_93_call_tests.sql
-- Every check prints "ok: …". Any failure stops the run with "TEST FAILED".
--
-- Actors (borrowed, untouched because of the rollback): three members a, b, c
-- who are on the list, and one member "out" who is not.

BEGIN;

DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a','b','c','out'];
BEGIN
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
            ORDER BY e.created_at LIMIT 4 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 4 THEN RAISE EXCEPTION 'TEST SETUP: need four members'; END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;

CREATE FUNCTION pg_temp.jwt_part(p text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT convert_from(decode(rpad(translate(p, '-_', '+/'), (ceil(length(p) / 4.0) * 4)::int, '='), 'base64'), 'UTF8')::jsonb
$$;

-- Lock on with a, b, c inside; chat and calls on; a test LiveKit key if the server has none yet.
INSERT INTO chat.settings (key, value) VALUES ('access', '"pilot"')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
INSERT INTO chat.settings (key, value)
VALUES ('pilot_employees', jsonb_build_array(current_setting('t.a'), current_setting('t.b'), current_setting('t.c')))
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
INSERT INTO chat.settings (key, value) VALUES ('mode', '"on"'), ('calls_enabled', 'true'), ('call_ring_seconds', '45')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'chat_livekit_key') THEN
    PERFORM vault.create_secret('APItest', 'chat_livekit_key');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'chat_livekit_secret') THEN
    PERFORM vault.create_secret('test-secret-test-secret-test-secret', 'chat_livekit_secret');
  END IF;
END $$;
-- Old calls of these people must not get in the way.
UPDATE chat.calls SET status = 'ended', outcome = COALESCE(outcome, 'missed'), ended_at = now()
 WHERE status <> 'ended'
   AND (caller_id IN (current_setting('t.a')::uuid, current_setting('t.b')::uuid, current_setting('t.c')::uuid)
     OR callee_id IN (current_setting('t.a')::uuid, current_setting('t.b')::uuid, current_setting('t.c')::uuid));
DELETE FROM chat.calls WHERE caller_id IN (current_setting('t.a')::uuid, current_setting('t.c')::uuid)
   AND created_at > now() - interval '10 minutes';
-- b has one device, so notifications get queued for b.
DELETE FROM chat.push_subscriptions WHERE employee_id = current_setting('t.b')::uuid;
INSERT INTO chat.push_subscriptions (employee_id, endpoint, p256dh, auth, user_agent)
VALUES (current_setting('t.b')::uuid, 'https://fcm.googleapis.com/fcm/send/call-test-' || gen_random_uuid(),
        repeat('A', 87), repeat('B', 22), 'call test');

SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM set_config('t.dm', chat.start_dm(current_setting('t.b')::uuid)::text, false);
  PERFORM set_config('t.dm_out', chat.start_dm(current_setting('t.out')::uuid)::text, false);
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN PERFORM set_config('t.dm_cb', chat.start_dm(current_setting('t.b')::uuid)::text, false); END $$;
RESET ROLE;
-- a group that "a" is in (the company group), for the "no calls in groups" check
DO $$ BEGIN
  PERFORM set_config('t.group', COALESCE((
    SELECT c.id::text FROM chat.conversations c
      JOIN chat.members m ON m.conversation_id = c.id AND m.employee_id = current_setting('t.a')::uuid AND m.left_at IS NULL
     WHERE c.type = 'group' AND c.origin <> 'bot' ORDER BY c.created_at LIMIT 1), ''), false);
END $$;
-- everything so far counts as read
UPDATE chat.members m SET last_read_seq = c.last_seq, last_delivered_seq = c.last_seq
  FROM chat.conversations c
 WHERE c.id = m.conversation_id AND m.conversation_id IN (current_setting('t.dm')::uuid, current_setting('t.dm_cb')::uuid);

-- 1. Nothing going on --------------------------------------------------------------------------
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb := chat.call_sync();
BEGIN
  IF NOT (j->>'enabled')::boolean OR jsonb_array_length(j->'calls') <> 0 OR (j->>'ring_seconds')::int <> 45 THEN
    RAISE EXCEPTION 'TEST FAILED: call_sync at rest = %', j;
  END IF;
  RAISE NOTICE 'ok: calls are on, nothing is ringing, ring time is 45 seconds';
END $$;

-- 2. Starting a call ---------------------------------------------------------------------------
DO $$
DECLARE j jsonb; parts text[]; p jsonb;
BEGIN
  j := chat.call_start(current_setting('t.dm')::uuid);
  PERFORM set_config('t.call', j #>> '{call,id}', false);
  PERFORM set_config('t.token', j->>'token', false);
  IF j #>> '{call,status}' <> 'ringing' OR j #>> '{call,caller_id}' <> current_setting('t.a')
     OR j #>> '{call,callee_id}' <> current_setting('t.b') OR (j #>> '{call,ring_left}')::int NOT BETWEEN 40 AND 45 THEN
    RAISE EXCEPTION 'TEST FAILED: new call = %', j->'call';
  END IF;
  IF j->>'url' <> 'wss://api.hagerstone.com/livekit' THEN RAISE EXCEPTION 'TEST FAILED: call address = %', j->>'url'; END IF;
  parts := string_to_array(j->>'token', '.');
  IF array_length(parts, 1) <> 3 THEN RAISE EXCEPTION 'TEST FAILED: the join ticket is not a token'; END IF;
  IF pg_temp.jwt_part(parts[1]) <> '{"alg":"HS256","typ":"JWT"}'::jsonb THEN RAISE EXCEPTION 'TEST FAILED: token header'; END IF;
  p := pg_temp.jwt_part(parts[2]);
  IF p->>'sub' <> current_setting('t.a') OR p #>> '{video,room}' <> 'call-' || current_setting('t.call')
     OR NOT (p #>> '{video,roomJoin}')::boolean
     OR (p->>'exp')::bigint - extract(epoch FROM now())::bigint NOT BETWEEN 3 * 3600 - 5 AND 3 * 3600 + 5 THEN
    RAISE EXCEPTION 'TEST FAILED: token content = %', p;
  END IF;
  RAISE NOTICE 'ok: the caller gets a ringing call and a join ticket for that call''s room only, good for 3 hours';
END $$;
RESET ROLE;
DO $$
DECLARE parts text[] := string_to_array(current_setting('t.token'), '.'); v_secret text; v_key text;
BEGIN
  SELECT decrypted_secret INTO v_secret FROM vault.decrypted_secrets WHERE name = 'chat_livekit_secret';
  SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'chat_livekit_key';
  IF parts[3] <> chat._b64url(extensions.hmac(convert_to(parts[1] || '.' || parts[2], 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256')) THEN
    RAISE EXCEPTION 'TEST FAILED: the ticket is not signed with the LiveKit secret';
  END IF;
  IF pg_temp.jwt_part(parts[2])->>'iss' <> v_key THEN RAISE EXCEPTION 'TEST FAILED: the ticket names another key'; END IF;
  IF position(v_secret IN current_setting('t.token')) > 0 THEN RAISE EXCEPTION 'TEST FAILED: the secret is inside the ticket'; END IF;
  IF NOT EXISTS (SELECT 1 FROM chat.push_outbox o
                  WHERE o.kind = 'call' AND o.call_id = current_setting('t.call')::uuid
                    AND o.employee_id = current_setting('t.b')::uuid AND o.state = 'pending') THEN
    RAISE EXCEPTION 'TEST FAILED: no notification queued for the person called';
  END IF;
  RAISE NOTICE 'ok: the ticket is signed with the server''s LiveKit secret, and a notification is queued for the person called';
END $$;
DO $$
DECLARE j jsonb; item jsonb;
BEGIN
  j := chat._push_claim(200);
  SELECT x.value INTO item FROM jsonb_array_elements(j) x WHERE x.value #>> '{payload,call}' = current_setting('t.call');
  IF item IS NULL OR item #>> '{payload,body}' NOT LIKE '%Incoming voice call'
     OR item #>> '{payload,url}' <> '/chat/' || current_setting('t.dm') THEN
    RAISE EXCEPTION 'TEST FAILED: call notification = %', item;
  END IF;
  RAISE NOTICE 'ok: the notification says who is calling and opens that chat';
END $$;

-- 3. Who may do what -----------------------------------------------------------------------------
SELECT pg_temp.act('b');
DO $$
DECLARE j jsonb := chat.call_sync();
BEGIN
  IF jsonb_array_length(j->'calls') <> 1 OR j #>> '{calls,0,id}' <> current_setting('t.call') THEN
    RAISE EXCEPTION 'TEST FAILED: the person called does not see the ringing call: %', j;
  END IF;
  RAISE NOTICE 'ok: the person called sees the ringing call when their app opens';
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.call_answer(current_setting('t.call')::uuid);
  RAISE EXCEPTION 'TEST FAILED: the caller answered their own call';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: the caller cannot answer their own call'; END $$;
DO $$ BEGIN
  PERFORM chat.call_start(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a second call was started during a call';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'chat: you are already on a call' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: a person on a call cannot start another one';
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN
  PERFORM chat.call_answer(current_setting('t.call')::uuid);
  RAISE EXCEPTION 'TEST FAILED: an outsider answered the call';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: an outsider cannot answer the call'; END $$;
DO $$ BEGIN
  PERFORM chat.call_end(current_setting('t.call')::uuid);
  RAISE EXCEPTION 'TEST FAILED: an outsider ended the call';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: an outsider cannot end the call'; END $$;
DO $$ BEGIN
  PERFORM chat.call_ping(current_setting('t.call')::uuid);
  RAISE EXCEPTION 'TEST FAILED: an outsider pinged the call';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: an outsider cannot look at the call'; END $$;

-- 4. Calling a person who is on a call: busy ---------------------------------------------------------
DO $$
DECLARE j jsonb; m chat.messages;
BEGIN
  j := chat.call_start(current_setting('t.dm_cb')::uuid);
  IF j #>> '{call,status}' <> 'ended' OR j #>> '{call,outcome}' <> 'busy' OR j ? 'token' THEN
    RAISE EXCEPTION 'TEST FAILED: call to a busy person = %', j;
  END IF;
  RAISE NOTICE 'ok: calling a person who is on a call ends at once as "busy", with no join ticket';
END $$;
RESET ROLE;
DO $$
DECLARE m chat.messages;
BEGIN
  SELECT * INTO m FROM chat.messages WHERE conversation_id = current_setting('t.dm_cb')::uuid ORDER BY seq DESC LIMIT 1;
  IF m.kind <> 'call' OR m.sender_id <> current_setting('t.c')::uuid OR m.meta #>> '{call,outcome}' <> 'busy'
     OR m.body <> 'Missed voice call' THEN
    RAISE EXCEPTION 'TEST FAILED: busy call line = % %', m.kind, m.meta;
  END IF;
  IF (chat._conv_json(current_setting('t.dm_cb')::uuid, current_setting('t.b')::uuid)->>'unread')::int <> 1 THEN
    RAISE EXCEPTION 'TEST FAILED: the busy person has no unread missed call';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM chat.push_outbox o WHERE o.message_id = m.id AND o.employee_id = current_setting('t.b')::uuid) THEN
    RAISE EXCEPTION 'TEST FAILED: no missed-call notification for the busy person';
  END IF;
  RAISE NOTICE 'ok: the busy person gets a "Missed voice call" line, unread, with a notification';
END $$;

-- 5. Answering -----------------------------------------------------------------------------------
SELECT pg_temp.act('b');
DO $$
DECLARE j jsonb; p jsonb;
BEGIN
  j := chat.call_answer(current_setting('t.call')::uuid);
  p := pg_temp.jwt_part(split_part(j->>'token', '.', 2));
  IF j #>> '{call,status}' <> 'active' OR p->>'sub' <> current_setting('t.b')
     OR p #>> '{video,room}' <> 'call-' || current_setting('t.call') THEN
    RAISE EXCEPTION 'TEST FAILED: answered call = % / %', j->'call', p;
  END IF;
  RAISE NOTICE 'ok: the person called answers and gets their own ticket for the same room';
END $$;
DO $$ BEGIN
  PERFORM chat.call_answer(current_setting('t.call')::uuid);
  RAISE EXCEPTION 'TEST FAILED: the call was answered twice';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'chat: this call is no longer ringing' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: a call can be answered once (a second device is told it no longer rings)';
END $$;
DO $$
DECLARE j jsonb := chat.call_ping(current_setting('t.call')::uuid);
BEGIN
  IF j->>'status' <> 'active' THEN RAISE EXCEPTION 'TEST FAILED: ping = %', j; END IF;
  RAISE NOTICE 'ok: a device on the call can say it is still there';
END $$;
RESET ROLE;
DO $$
DECLARE j jsonb := chat._push_claim(200);
BEGIN
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(j) x WHERE x.value #>> '{payload,call}' = current_setting('t.call')) THEN
    RAISE EXCEPTION 'TEST FAILED: "incoming call" notification after the call was answered';
  END IF;
  RAISE NOTICE 'ok: no "incoming call" notification goes out once the call is answered';
END $$;

-- 6. Hanging up: completed ---------------------------------------------------------------------------
UPDATE chat.calls SET answered_at = now() - interval '125 seconds' WHERE id = current_setting('t.call')::uuid;
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb := chat.call_end(current_setting('t.call')::uuid);
BEGIN
  IF j->>'status' <> 'ended' OR j->>'outcome' <> 'completed' OR (j->>'seconds')::int NOT BETWEEN 124 AND 127 THEN
    RAISE EXCEPTION 'TEST FAILED: ended call = %', j;
  END IF;
  j := chat.call_end(current_setting('t.call')::uuid);
  IF j->>'outcome' <> 'completed' THEN RAISE EXCEPTION 'TEST FAILED: ending twice changed the call'; END IF;
  IF jsonb_array_length(chat.call_sync()->'calls') <> 0 THEN RAISE EXCEPTION 'TEST FAILED: ended call still listed'; END IF;
  RAISE NOTICE 'ok: hanging up ends the call as "completed" with its length; hanging up twice changes nothing';
END $$;
RESET ROLE;
DO $$
DECLARE m chat.messages; n int;
BEGIN
  SELECT * INTO m FROM chat.messages WHERE conversation_id = current_setting('t.dm')::uuid ORDER BY seq DESC LIMIT 1;
  IF m.kind <> 'call' OR m.sender_id <> current_setting('t.a')::uuid OR m.meta #>> '{call,outcome}' <> 'completed'
     OR (m.meta #>> '{call,seconds}')::int NOT BETWEEN 124 AND 127 OR m.body <> 'Voice call' THEN
    RAISE EXCEPTION 'TEST FAILED: call line = % % %', m.kind, m.body, m.meta;
  END IF;
  IF (SELECT message_id FROM chat.calls WHERE id = current_setting('t.call')::uuid) IS DISTINCT FROM m.id THEN
    RAISE EXCEPTION 'TEST FAILED: the call does not point at its line in the chat';
  END IF;
  SELECT count(*) INTO n FROM chat.messages
   WHERE conversation_id = current_setting('t.dm')::uuid AND kind = 'call';
  IF n <> 1 THEN RAISE EXCEPTION 'TEST FAILED: % call lines for one call', n; END IF;
  IF (chat._conv_json(current_setting('t.dm')::uuid, current_setting('t.b')::uuid)->>'unread')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: a call the person took part in counts as unread';
  END IF;
  IF EXISTS (SELECT 1 FROM chat.push_outbox o WHERE o.message_id = m.id) THEN
    RAISE EXCEPTION 'TEST FAILED: a notification was queued for a completed call';
  END IF;
  PERFORM set_config('t.line', m.id::text, false);
  RAISE NOTICE 'ok: the chat gets one "Voice call" line with the length; not unread, no notification';
END $$;

-- 7. The line in the chat cannot be changed --------------------------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.edit_message(current_setting('t.line')::uuid, 'changed', NULL);
  RAISE EXCEPTION 'TEST FAILED: a call line was edited';
EXCEPTION WHEN insufficient_privilege OR raise_exception OR invalid_parameter_value THEN
  RAISE NOTICE 'ok: a call line cannot be edited';
END $$;
DO $$ BEGIN
  PERFORM chat.delete_message(current_setting('t.line')::uuid, true);
  RAISE EXCEPTION 'TEST FAILED: a call line was deleted for everyone';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: a call line cannot be deleted for everyone'; END $$;
DO $$ BEGIN
  PERFORM chat.forward_message(current_setting('t.line')::uuid, ARRAY[current_setting('t.dm')::uuid], ARRAY[gen_random_uuid()]);
  RAISE EXCEPTION 'TEST FAILED: a call line was forwarded';
EXCEPTION WHEN insufficient_privilege OR raise_exception OR invalid_parameter_value THEN
  RAISE NOTICE 'ok: a call line cannot be forwarded';
END $$;
DO $$
DECLARE j jsonb := chat.delete_message(current_setting('t.line')::uuid, false);
BEGIN
  IF NOT (j->>'hidden')::boolean THEN RAISE EXCEPTION 'TEST FAILED: delete for me = %', j; END IF;
  RAISE NOTICE 'ok: a person can still remove a call line from their own view';
END $$;

-- 8. Decline ---------------------------------------------------------------------------------------
DO $$ BEGIN
  PERFORM set_config('t.call', chat.call_start(current_setting('t.dm')::uuid) #>> '{call,id}', false);
END $$;
SELECT pg_temp.act('b');
DO $$
DECLARE j jsonb := chat.call_decline(current_setting('t.call')::uuid);
BEGIN
  IF j->>'status' <> 'ended' OR j->>'outcome' <> 'declined' THEN RAISE EXCEPTION 'TEST FAILED: declined call = %', j; END IF;
  RAISE NOTICE 'ok: the person called can decline';
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (chat._conv_json(current_setting('t.dm')::uuid, current_setting('t.b')::uuid)->>'unread')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: a declined call counts as unread for the person who declined';
  END IF;
  RAISE NOTICE 'ok: a call the person declined is not unread for them';
END $$;

-- 9. The caller gives up before an answer: missed --------------------------------------------------------
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb;
BEGIN
  PERFORM set_config('t.call', chat.call_start(current_setting('t.dm')::uuid) #>> '{call,id}', false);
  j := chat.call_end(current_setting('t.call')::uuid);
  IF j->>'outcome' <> 'missed' THEN RAISE EXCEPTION 'TEST FAILED: cancelled call = %', j; END IF;
  RAISE NOTICE 'ok: a call the caller gives up on is a missed call';
END $$;
RESET ROLE;
DO $$
DECLARE m chat.messages; j jsonb;
BEGIN
  SELECT * INTO m FROM chat.messages WHERE conversation_id = current_setting('t.dm')::uuid ORDER BY seq DESC LIMIT 1;
  IF m.body <> 'Missed voice call' OR m.meta #>> '{call,outcome}' <> 'missed' THEN
    RAISE EXCEPTION 'TEST FAILED: missed call line = % %', m.body, m.meta;
  END IF;
  IF (chat._conv_json(current_setting('t.dm')::uuid, current_setting('t.b')::uuid)->>'unread')::int <> 1 THEN
    RAISE EXCEPTION 'TEST FAILED: a missed call is not unread';
  END IF;
  IF (chat._conv_json(current_setting('t.dm')::uuid, current_setting('t.a')::uuid)->>'unread')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: the caller has an unread line for their own call';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM chat.push_outbox o WHERE o.message_id = m.id AND o.employee_id = current_setting('t.b')::uuid) THEN
    RAISE EXCEPTION 'TEST FAILED: no notification for a missed call';
  END IF;
  j := chat._push_claim(200);
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(j) x WHERE x.value #>> '{payload,call}' = current_setting('t.call')) THEN
    RAISE EXCEPTION 'TEST FAILED: "incoming call" notification for a call that is over';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j) x
                  WHERE x.value #>> '{payload,message}' = m.id::text AND x.value #>> '{payload,body}' LIKE '%Missed voice call') THEN
    RAISE EXCEPTION 'TEST FAILED: missed-call notification text';
  END IF;
  RAISE NOTICE 'ok: a missed call is unread for the person called and they get a "Missed voice call" notification';
END $$;

-- 10. Nobody answers and no device says so: the sweep closes it --------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM set_config('t.call', chat.call_start(current_setting('t.dm')::uuid) #>> '{call,id}', false);
END $$;
RESET ROLE;
DO $$
DECLARE n int;
BEGIN
  n := chat._calls_sweep();
  IF n <> 0 THEN RAISE EXCEPTION 'TEST FAILED: the sweep closed a call that still rings'; END IF;
  UPDATE chat.calls SET created_at = now() - interval '70 seconds' WHERE id = current_setting('t.call')::uuid;
  n := chat._calls_sweep();
  IF n <> 1 OR (SELECT outcome FROM chat.calls WHERE id = current_setting('t.call')::uuid) <> 'missed' THEN
    RAISE EXCEPTION 'TEST FAILED: a call that rang out was not closed as missed (%)', n;
  END IF;
  RAISE NOTICE 'ok: a call nobody answers is closed as missed by the server itself';
END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM chat.call_answer(current_setting('t.call')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a call that rang out was answered';
EXCEPTION WHEN raise_exception THEN RAISE NOTICE 'ok: a call that rang out can no longer be answered'; END $$;

-- 11. Both devices vanish during a call ------------------------------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM set_config('t.call', chat.call_start(current_setting('t.dm')::uuid) #>> '{call,id}', false);
END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN PERFORM chat.call_answer(current_setting('t.call')::uuid); END $$;
RESET ROLE;
DO $$
DECLARE n int;
BEGIN
  IF chat._calls_sweep() <> 0 THEN RAISE EXCEPTION 'TEST FAILED: the sweep closed a call that is going on'; END IF;
  UPDATE chat.calls SET last_ping_at = now() - interval '5 minutes' WHERE id = current_setting('t.call')::uuid;
  n := chat._calls_sweep();
  IF n <> 1 OR (SELECT outcome FROM chat.calls WHERE id = current_setting('t.call')::uuid) <> 'completed' THEN
    RAISE EXCEPTION 'TEST FAILED: an abandoned call was not closed (%)', n;
  END IF;
  RAISE NOTICE 'ok: a call whose devices all went away is closed by the server, so nobody stays "busy" for ever';
END $$;

-- 12. Refusals ---------------------------------------------------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.call_start(current_setting('t.dm')::uuid, true);
  RAISE EXCEPTION 'TEST FAILED: a video call started';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'chat: video calls are not available yet' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: video calls are refused for now';
END $$;
DO $$ BEGIN
  PERFORM chat.call_start(current_setting('t.dm_out')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a person outside the list was called';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'chat: this person does not use chat yet' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: a person who does not have chat cannot be called';
END $$;
DO $$ BEGIN
  IF current_setting('t.group') = '' THEN RAISE NOTICE 'ok: (group call test skipped: this person is in no group)'; RETURN; END IF;
  PERFORM chat.call_start(current_setting('t.group')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a call started in a group';
EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: calls are refused in groups';
END $$;
DO $$ BEGIN
  PERFORM chat.call_start(current_setting('t.dm_cb')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a call started in someone else''s chat';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: nobody can call through a chat they are not in'; END $$;
RESET ROLE;
UPDATE chat.settings SET value = 'false' WHERE key = 'calls_enabled';
SELECT pg_temp.act('a');
DO $$ BEGIN
  IF (chat.call_sync()->>'enabled')::boolean THEN RAISE EXCEPTION 'TEST FAILED: call_sync says calls are on'; END IF;
  PERFORM chat.call_start(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a call started while calls are off';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'chat: calls are switched off right now' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: with the switch off, the app is told so and no call starts';
END $$;
RESET ROLE;
UPDATE chat.settings SET value = 'true' WHERE key = 'calls_enabled';
UPDATE chat.settings SET value = '"read_only"' WHERE key = 'mode';
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.call_start(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: a call started while chat is read-only';
EXCEPTION WHEN raise_exception THEN RAISE NOTICE 'ok: no calls while chat is read-only'; END $$;
RESET ROLE;
UPDATE chat.settings SET value = '"on"' WHERE key = 'mode';

-- 13. Too many calls ------------------------------------------------------------------------------------
INSERT INTO chat.calls (conversation_id, caller_id, callee_id, status, outcome, ended_at)
SELECT current_setting('t.dm')::uuid, current_setting('t.a')::uuid, current_setting('t.b')::uuid, 'ended', 'missed', now()
  FROM generate_series(1, 10);
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.call_start(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: no limit on calls';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'chat: too many calls, wait a few minutes' THEN RAISE EXCEPTION 'TEST FAILED: wrong refusal: %', SQLERRM; END IF;
  RAISE NOTICE 'ok: one person cannot ring others again and again (10 calls in 5 minutes)';
END $$;

-- 14. The person kept out by the lock ----------------------------------------------------------------------
SELECT pg_temp.act('out');
DO $$ BEGIN
  PERFORM chat.call_sync();
  RAISE EXCEPTION 'TEST FAILED: a person outside the list asked about calls';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: a person outside the list cannot use calls at all'; END $$;

-- 15. Permissions ----------------------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['chat.call_start(uuid, boolean)', 'chat.call_answer(uuid)', 'chat.call_decline(uuid)',
                           'chat.call_end(uuid)', 'chat.call_ping(uuid)', 'chat.call_sync()'] LOOP
    IF has_function_privilege('anon', f, 'EXECUTE') THEN RAISE EXCEPTION 'TEST FAILED: % is open without a login', f; END IF;
    IF NOT has_function_privilege('authenticated', f, 'EXECUTE') THEN RAISE EXCEPTION 'TEST FAILED: % is closed to staff', f; END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY['chat._call_token(uuid, uuid)', 'chat._call_finish(uuid, text, uuid)', 'chat._calls_sweep()',
                           'chat._call_tell(chat.calls)', 'chat._call_json(chat.calls)'] LOOP
    IF has_function_privilege('authenticated', f, 'EXECUTE') OR has_function_privilege('anon', f, 'EXECUTE') THEN
      RAISE EXCEPTION 'TEST FAILED: % can be called from a browser', f;
    END IF;
  END LOOP;
  IF has_table_privilege('authenticated', 'chat.calls', 'SELECT') OR has_table_privilege('anon', 'chat.calls', 'SELECT') THEN
    RAISE EXCEPTION 'TEST FAILED: the calls table can be read from a browser';
  END IF;
  RAISE NOTICE 'ok: only signed-in staff can use calls; the ticket maker and the table are closed to browsers';
END $$;

SELECT 'ALL CALL TESTS PASSED' AS result;
ROLLBACK;
