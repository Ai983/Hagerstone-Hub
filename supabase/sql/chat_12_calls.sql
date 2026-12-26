-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 12: voice calls (one person to one person)
-- ═════════════════════════════════════════════════════════════════════════════
-- Apply after chat_08_work.sql, as role postgres. Safe to re-run.
--
-- How a call works:
--   * The sound itself goes through LiveKit on our own server (/opt/livekit).
--     Each call gets its own LiveKit room, named call-<call id>.
--   * This file is everything else: who may call whom, ringing, answering,
--     ending, the "Missed voice call" line in the chat, and the join ticket.
--   * A join ticket (LiveKit token) is made HERE, only for the two people of
--     that call, and only by call_start (caller) and call_answer (the person
--     called). It is signed with the LiveKit secret kept in the vault:
--       chat_livekit_key     the API key from /opt/livekit/livekit.yaml
--       chat_livekit_secret  its secret
--     The browser never sees the secret.
--   * A call is "ringing", then "active", then "ended" with an outcome:
--       completed  they talked
--       missed     nobody answered, or the caller gave up first
--       declined   the person called pressed Decline
--       busy       the person called was on another call
--   * Every finished call leaves one message of kind 'call' in the private
--     chat (sent by the caller), so the history shows it like WhatsApp does.
--   * Nothing is recorded. No sound is stored anywhere.
--
-- Switch: setting calls_enabled (true/false). Undo everything: set it to false.

CREATE TABLE IF NOT EXISTS chat.calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  caller_id        uuid NOT NULL REFERENCES public.employees(id),
  callee_id        uuid NOT NULL REFERENCES public.employees(id),
  video            boolean NOT NULL DEFAULT false,
  status           text NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing','active','ended')),
  outcome          text CHECK (outcome IN ('completed','missed','declined','busy')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  answered_at      timestamptz,
  ended_at         timestamptz,
  ended_by         uuid REFERENCES public.employees(id),
  -- refreshed by the devices on the call; a call nobody refreshes is closed by the sweep
  last_ping_at     timestamptz NOT NULL DEFAULT now(),
  message_id       uuid REFERENCES chat.messages(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS calls_caller_open_idx ON chat.calls (caller_id) WHERE status <> 'ended';
CREATE INDEX IF NOT EXISTS calls_callee_open_idx ON chat.calls (callee_id) WHERE status <> 'ended';
CREATE INDEX IF NOT EXISTS calls_conversation_idx ON chat.calls (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS calls_caller_recent_idx ON chat.calls (caller_id, created_at DESC);

ALTER TABLE chat.calls ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.calls FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.calls TO service_role;

INSERT INTO chat.settings (key, value) VALUES
  ('calls_enabled',     'true'),
  ('call_ring_seconds', '45'),
  ('livekit_url',       '"wss://api.hagerstone.com/livekit"')
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────────
-- Join ticket
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._b64url(p bytea)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT rtrim(translate(encode(p, 'base64'), E'+/\n', '-_'), '=')
$$;

-- A LiveKit access token (a JWT signed with HMAC-SHA256) that lets p_emp into
-- the room of this one call, and nowhere else, for the next 3 hours.
CREATE OR REPLACE FUNCTION chat._call_token(p_call uuid, p_emp uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_key text;
  v_secret text;
  v_head text;
  v_body text;
  v_now bigint := extract(epoch FROM now())::bigint;
BEGIN
  SELECT s.decrypted_secret INTO v_key FROM vault.decrypted_secrets s WHERE s.name = 'chat_livekit_key' LIMIT 1;
  SELECT s.decrypted_secret INTO v_secret FROM vault.decrypted_secrets s WHERE s.name = 'chat_livekit_secret' LIMIT 1;
  IF v_key IS NULL OR v_secret IS NULL THEN
    RAISE EXCEPTION 'chat: calls are not set up on the server yet' USING ERRCODE = 'P0001';
  END IF;
  v_head := chat._b64url(convert_to('{"alg":"HS256","typ":"JWT"}', 'UTF8'));
  v_body := chat._b64url(convert_to(jsonb_build_object(
      'iss', v_key,
      'sub', p_emp::text,
      'name', COALESCE((SELECT e.name FROM public.employees e WHERE e.id = p_emp), ''),
      'nbf', v_now - 30,
      'exp', v_now + 3 * 3600,
      'video', jsonb_build_object(
        'room', 'call-' || p_call::text,
        'roomJoin', true,
        'canPublish', true,
        'canSubscribe', true,
        'canPublishData', true))::text, 'UTF8'));
  RETURN v_head || '.' || v_body || '.' ||
         chat._b64url(extensions.hmac(convert_to(v_head || '.' || v_body, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256'));
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Helpers
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._ring_seconds()
RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT GREATEST(15, LEAST(120, (chat._setting('call_ring_seconds', '45') #>> '{}')::int))
$$;

-- Still going on? A ringing call lives for the ring time (plus a little slack);
-- an active call lives while at least one device keeps refreshing it.
CREATE OR REPLACE FUNCTION chat._call_live(c chat.calls)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT (c.status = 'ringing' AND c.created_at > now() - make_interval(secs => chat._ring_seconds() + 20))
      OR (c.status = 'active' AND c.last_ping_at > now() - interval '90 seconds')
$$;

CREATE OR REPLACE FUNCTION chat._call_json(c chat.calls)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', c.id,
    'conversation_id', c.conversation_id,
    'caller_id', c.caller_id,
    'callee_id', c.callee_id,
    'video', c.video,
    'status', c.status,
    'outcome', c.outcome,
    'created_at', c.created_at,
    'answered_at', c.answered_at,
    'ended_at', c.ended_at,
    -- seconds of ringing left, worked out here so a wrong clock on a phone does not matter
    'ring_left', CASE WHEN c.status = 'ringing'
                      THEN GREATEST(0, chat._ring_seconds() - extract(epoch FROM now() - c.created_at)::int) ELSE 0 END,
    'seconds', CASE WHEN c.answered_at IS NOT NULL
                    THEN GREATEST(0, extract(epoch FROM COALESCE(c.ended_at, now()) - c.answered_at)::int) ELSE 0 END)
$$;

-- Tells both people's devices that this call changed.
CREATE OR REPLACE FUNCTION chat._call_tell(c chat.calls)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE j jsonb := jsonb_build_object('call', chat._call_json(c));
BEGIN
  PERFORM chat._send_to(c.caller_id, 'call', j);
  PERFORM chat._send_to(c.callee_id, 'call', j);
END $$;

-- Closes a call and writes its line into the chat. Does nothing if it is closed already.
CREATE OR REPLACE FUNCTION chat._call_finish(p_call uuid, p_outcome text, p_by uuid)
RETURNS chat.calls LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  c chat.calls;
  msg chat.messages;
  v_seconds int := 0;
BEGIN
  SELECT * INTO c FROM chat.calls WHERE id = p_call FOR UPDATE;
  IF NOT FOUND OR c.status = 'ended' THEN RETURN c; END IF;

  IF c.answered_at IS NOT NULL THEN
    v_seconds := GREATEST(0, extract(epoch FROM now() - c.answered_at)::int);
  END IF;
  UPDATE chat.calls
     SET status = 'ended', outcome = p_outcome, ended_at = now(), ended_by = p_by
   WHERE id = p_call
   RETURNING * INTO c;

  -- The line in the chat. The words are for notifications; the app writes its own from meta.
  msg := chat._insert_message(
    gen_random_uuid(), c.conversation_id, c.caller_id, 'call',
    CASE WHEN p_outcome IN ('missed', 'busy') THEN 'Missed voice call' ELSE 'Voice call' END,
    NULL, NULL, false, NULL, false,
    jsonb_build_object('call', jsonb_build_object(
      'id', c.id, 'video', c.video, 'outcome', p_outcome, 'seconds', v_seconds)),
    NULL, NULL);
  UPDATE chat.calls SET message_id = msg.id WHERE id = p_call RETURNING * INTO c;

  -- A call the other person took part in (talked, or pressed Decline) is not "unread" for them.
  IF p_outcome IN ('completed', 'declined') THEN
    UPDATE chat.members
       SET last_read_seq = msg.seq, last_delivered_seq = GREATEST(last_delivered_seq, msg.seq)
     WHERE conversation_id = c.conversation_id AND employee_id = c.callee_id
       AND left_at IS NULL AND last_read_seq = msg.seq - 1;
    IF FOUND THEN
      PERFORM chat._send_to(c.callee_id, 'read_self', jsonb_build_object(
        'conversation_id', c.conversation_id, 'last_read_seq', msg.seq));
    END IF;
  END IF;

  PERFORM chat._call_tell(c);
  RETURN c;
END $$;

-- Every minute: close calls that rang out with no device left to say so, and
-- calls whose devices all went away (browser closed, phone died).
CREATE OR REPLACE FUNCTION chat._calls_sweep()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN
    SELECT c.id, c.status FROM chat.calls c
     WHERE c.status <> 'ended'
       AND ((c.status = 'ringing' AND c.created_at < now() - make_interval(secs => chat._ring_seconds() + 20))
         OR (c.status = 'active' AND (c.last_ping_at < now() - interval '90 seconds'
                                   OR c.answered_at < now() - interval '3 hours')))
  LOOP
    PERFORM chat._call_finish(r.id, CASE WHEN r.status = 'ringing' THEN 'missed' ELSE 'completed' END, NULL);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Browser side
-- ─────────────────────────────────────────────────────────────────────────────

-- Asked when chat starts and whenever the live connection comes back: are calls
-- on, and is a call of mine ringing or going on right now?
CREATE OR REPLACE FUNCTION chat.call_sync()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  RETURN jsonb_build_object(
    'enabled', chat._setting('calls_enabled', 'true') = 'true'::jsonb,
    'ring_seconds', chat._ring_seconds(),
    'calls', COALESCE((
      SELECT jsonb_agg(chat._call_json(c) ORDER BY c.created_at)
        FROM chat.calls c
       WHERE c.status <> 'ended' AND (c.caller_id = v_me OR c.callee_id = v_me) AND chat._call_live(c)), '[]'::jsonb));
END $$;

-- Start a voice call in a private chat. Answer: { call, token, url }.
-- token and url are missing when the call ended at once (the other person is busy).
CREATE OR REPLACE FUNCTION chat.call_start(p_conversation uuid, p_video boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  conv chat.conversations;
  v_other uuid;
  c chat.calls;
BEGIN
  PERFORM chat._require_writable();
  IF chat._setting('calls_enabled', 'true') <> 'true'::jsonb THEN
    RAISE EXCEPTION 'chat: calls are switched off right now' USING ERRCODE = 'P0001';
  END IF;
  IF COALESCE(p_video, false) THEN
    RAISE EXCEPTION 'chat: video calls are not available yet' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO conv FROM chat.conversations WHERE id = p_conversation;
  IF NOT FOUND OR NOT chat._is_active_member(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  IF conv.type <> 'dm' OR conv.origin = 'bot' THEN
    RAISE EXCEPTION 'chat: calls work in private chats only' USING ERRCODE = '22023';
  END IF;
  SELECT m.employee_id INTO v_other FROM chat.members m
   WHERE m.conversation_id = p_conversation AND m.employee_id <> v_me AND m.left_at IS NULL LIMIT 1;
  IF v_other IS NULL THEN
    RAISE EXCEPTION 'chat: there is nobody to call in this chat' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = v_other AND e.is_active AND e.auth_user_id IS NOT NULL)
     OR NOT chat._allowed(v_other) THEN
    RAISE EXCEPTION 'chat: this person does not use chat yet' USING ERRCODE = 'P0001';
  END IF;

  -- One call is set up at a time, so two people calling each other in the same
  -- second cannot both get through.
  PERFORM pg_advisory_xact_lock(7420112);
  PERFORM chat._calls_sweep();

  IF (SELECT count(*) FROM chat.calls x WHERE x.caller_id = v_me AND x.created_at > now() - interval '5 minutes') >= 10 THEN
    RAISE EXCEPTION 'chat: too many calls, wait a few minutes' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM chat.calls x
              WHERE x.status <> 'ended' AND (x.caller_id = v_me OR x.callee_id = v_me) AND chat._call_live(x)) THEN
    RAISE EXCEPTION 'chat: you are already on a call' USING ERRCODE = 'P0001';
  END IF;

  INSERT INTO chat.calls (conversation_id, caller_id, callee_id, video)
  VALUES (p_conversation, v_me, v_other, false)
  RETURNING * INTO c;

  IF EXISTS (SELECT 1 FROM chat.calls x
              WHERE x.id <> c.id AND x.status <> 'ended'
                AND (x.caller_id = v_other OR x.callee_id = v_other) AND chat._call_live(x)) THEN
    c := chat._call_finish(c.id, 'busy', NULL);
    RETURN jsonb_build_object('call', chat._call_json(c));
  END IF;

  PERFORM chat._call_tell(c);
  -- A notification for a phone or computer where the Hub is not on screen.
  IF EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = v_other) THEN
    INSERT INTO chat.push_outbox (employee_id, kind, conversation_id, call_id)
    VALUES (v_other, 'call', p_conversation, c.id);
    PERFORM chat._push_kick();
  END IF;

  RETURN jsonb_build_object(
    'call', chat._call_json(c),
    'token', chat._call_token(c.id, v_me),
    'url', chat._setting('livekit_url', '"wss://api.hagerstone.com/livekit"') #>> '{}');
END $$;

-- The person called picks up. Answer: { call, token, url }.
CREATE OR REPLACE FUNCTION chat.call_answer(p_call uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.calls;
BEGIN
  SELECT * INTO c FROM chat.calls WHERE id = p_call FOR UPDATE;
  IF NOT FOUND OR c.callee_id <> v_me THEN
    RAISE EXCEPTION 'chat: this call is not for you' USING ERRCODE = '42501';
  END IF;
  IF c.status <> 'ringing' OR NOT chat._call_live(c) THEN
    RAISE EXCEPTION 'chat: this call is no longer ringing' USING ERRCODE = 'P0001';
  END IF;
  UPDATE chat.calls SET status = 'active', answered_at = now(), last_ping_at = now()
   WHERE id = p_call RETURNING * INTO c;
  PERFORM chat._call_tell(c);
  RETURN jsonb_build_object(
    'call', chat._call_json(c),
    'token', chat._call_token(c.id, v_me),
    'url', chat._setting('livekit_url', '"wss://api.hagerstone.com/livekit"') #>> '{}');
END $$;

-- The person called presses Decline.
CREATE OR REPLACE FUNCTION chat.call_decline(p_call uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.calls;
BEGIN
  SELECT * INTO c FROM chat.calls WHERE id = p_call;
  IF NOT FOUND OR c.callee_id <> v_me THEN
    RAISE EXCEPTION 'chat: this call is not for you' USING ERRCODE = '42501';
  END IF;
  IF c.status = 'ringing' THEN c := chat._call_finish(p_call, 'declined', v_me); END IF;
  RETURN chat._call_json(c);
END $$;

-- Either person hangs up. Before an answer: the caller giving up is a missed
-- call, the person called hanging up is a decline.
CREATE OR REPLACE FUNCTION chat.call_end(p_call uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.calls;
BEGIN
  SELECT * INTO c FROM chat.calls WHERE id = p_call;
  IF NOT FOUND OR v_me NOT IN (c.caller_id, c.callee_id) THEN
    RAISE EXCEPTION 'chat: this call is not yours' USING ERRCODE = '42501';
  END IF;
  IF c.status = 'ringing' THEN
    c := chat._call_finish(p_call, CASE WHEN v_me = c.caller_id THEN 'missed' ELSE 'declined' END, v_me);
  ELSIF c.status = 'active' THEN
    c := chat._call_finish(p_call, 'completed', v_me);
  END IF;
  RETURN chat._call_json(c);
END $$;

-- "My device is still on this call." Sent every 20 seconds. The answer is the
-- call as the server sees it, so a device that missed the end learns of it.
CREATE OR REPLACE FUNCTION chat.call_ping(p_call uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.calls;
BEGIN
  UPDATE chat.calls SET last_ping_at = now()
   WHERE id = p_call AND status <> 'ended' AND v_me IN (caller_id, callee_id);
  SELECT * INTO c FROM chat.calls WHERE id = p_call AND v_me IN (caller_id, callee_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chat: this call is not yours' USING ERRCODE = '42501';
  END IF;
  RETURN chat._call_json(c);
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-calls-sweep') THEN
    PERFORM cron.unschedule('chat-calls-sweep');
  END IF;
  PERFORM cron.schedule('chat-calls-sweep', '* * * * *', 'SELECT chat._calls_sweep()');
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Grants (same rule as chat_02: names starting with _ are not for the browser)
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE f record;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure AS sig, p.proname
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'chat'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
    IF f.proname NOT LIKE '\_%' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f.sig);
    END IF;
  END LOOP;
END $$;
