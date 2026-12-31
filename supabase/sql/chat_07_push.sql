-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat: phone and desktop notifications (Web Push)
--
-- How it works
--   1. A browser that allowed notifications stores its "push address" here
--      (chat.push_subscriptions) through chat.register_push().
--   2. Every new message adds one row per person to notify to chat.push_outbox,
--      in the same transaction as the message, and pokes the edge function
--      `chat-push` (pg_net). A cron job pokes it again every minute, so a
--      notification that failed is retried.
--   3. `chat-push` asks chat._push_claim() what to send, sends it, and reports
--      back through chat._push_done().
--
-- Nothing here can stop a message from being sent: every notification step
-- swallows its own errors.
--
-- Apply on the live server as postgres:
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -1 -f chat_07_push.sql
-- Needs (one time, not in this file): setting `vapid_public_key` and the vault
-- secret `chat_vapid_private_jwk`. See scripts/chat/make-vapid.mjs.
-- ═════════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS chat.push_subscriptions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  endpoint      text NOT NULL UNIQUE,
  p256dh        text NOT NULL,
  auth          text NOT NULL,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_ok_at    timestamptz,
  fail_count    int NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS push_subscriptions_employee_idx ON chat.push_subscriptions (employee_id);

-- A delivery queue, not chat history: finished rows are removed after a week.
CREATE TABLE IF NOT EXISTS chat.push_outbox (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id      uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  kind             text NOT NULL DEFAULT 'message' CHECK (kind IN ('message','test')),
  conversation_id  uuid REFERENCES chat.conversations(id) ON DELETE CASCADE,
  message_id       uuid REFERENCES chat.messages(id) ON DELETE CASCADE,
  seq              bigint,
  state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','skipped','failed')),
  attempts         int NOT NULL DEFAULT 0,
  next_try_at      timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  done_at          timestamptz,
  note             text
);
CREATE INDEX IF NOT EXISTS push_outbox_due_idx ON chat.push_outbox (next_try_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS push_outbox_done_idx ON chat.push_outbox (done_at) WHERE state <> 'pending';

-- Added with voice calls (chat_12_calls.sql): a row can also announce an incoming call.
ALTER TABLE chat.push_outbox ADD COLUMN IF NOT EXISTS call_id uuid;
ALTER TABLE chat.push_outbox DROP CONSTRAINT IF EXISTS push_outbox_kind_check;
ALTER TABLE chat.push_outbox ADD CONSTRAINT push_outbox_kind_check CHECK (kind IN ('message','test','call'));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['push_subscriptions', 'push_outbox'] LOOP
    EXECUTE format('ALTER TABLE chat.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON chat.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON chat.%I TO service_role', t);
  END LOOP;
END $$;

INSERT INTO chat.settings (key, value) VALUES
  ('push_enabled', 'true'),
  ('push_url',     '"https://api.hagerstone.com/functions/v1/chat-push"'),
  ('push_subject', '"https://hub.hagerstone.com"')
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────────
-- Browser side. chat._setup_me() (chat_18_setup.sql) instead of chat._me(): a person for whom
-- chat is still locked may already set up notifications while `access` is "setup".
-- ─────────────────────────────────────────────────────────────────────────────

-- Only the real push services are accepted, so nobody can make our server call
-- an address of their choosing.
CREATE OR REPLACE FUNCTION chat._push_endpoint_ok(p_endpoint text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT p_endpoint IS NOT NULL
     AND length(p_endpoint) BETWEEN 20 AND 2000
     AND p_endpoint ~ '^https://([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)/[^[:space:]]+$'
$$;

CREATE OR REPLACE FUNCTION chat.register_push(
  p_endpoint text, p_p256dh text, p_auth text, p_user_agent text DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._setup_me();
  v_id uuid;
BEGIN
  IF NOT chat._push_endpoint_ok(p_endpoint) THEN
    RAISE EXCEPTION 'chat: this browser''s notification address is not supported' USING ERRCODE = '22023';
  END IF;
  IF COALESCE(p_p256dh, '') !~ '^[A-Za-z0-9_-]{80,100}$' OR COALESCE(p_auth, '') !~ '^[A-Za-z0-9_-]{16,40}$' THEN
    RAISE EXCEPTION 'chat: bad notification keys' USING ERRCODE = '22023';
  END IF;

  -- The same browser signing in as someone else moves to that person.
  INSERT INTO chat.push_subscriptions (employee_id, endpoint, p256dh, auth, user_agent)
  VALUES (v_me, p_endpoint, p_p256dh, p_auth, left(p_user_agent, 400))
  ON CONFLICT (endpoint) DO UPDATE
     SET employee_id = EXCLUDED.employee_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
         user_agent = EXCLUDED.user_agent, last_seen_at = now(), fail_count = 0
  RETURNING id INTO v_id;

  -- Keep at most 10 devices per person; the ones not seen for longest go.
  DELETE FROM chat.push_subscriptions s
   WHERE s.employee_id = v_me
     AND s.id IN (SELECT x.id FROM chat.push_subscriptions x WHERE x.employee_id = v_me
                   ORDER BY x.last_seen_at DESC OFFSET 10);
  RETURN v_id;
END $$;

-- Called on sign-out and when the person switches notifications off.
CREATE OR REPLACE FUNCTION chat.unregister_push(p_endpoint text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._setup_me();
BEGIN
  DELETE FROM chat.push_subscriptions WHERE endpoint = p_endpoint AND employee_id = v_me;
END $$;

CREATE OR REPLACE FUNCTION chat.push_devices()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._setup_me();
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'id', s.id, 'endpoint', s.endpoint, 'user_agent', s.user_agent,
             'created_at', s.created_at, 'last_seen_at', s.last_seen_at, 'last_ok_at', s.last_ok_at)
           ORDER BY s.last_seen_at DESC)
      FROM chat.push_subscriptions s WHERE s.employee_id = v_me), '[]'::jsonb);
END $$;

-- "Send me a test notification". Returns how many of my devices it goes to.
CREATE OR REPLACE FUNCTION chat.push_test()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._setup_me();
  v_devices int;
BEGIN
  SELECT count(*) INTO v_devices FROM chat.push_subscriptions WHERE employee_id = v_me;
  IF v_devices = 0 THEN RETURN 0; END IF;
  IF (SELECT count(*) FROM chat.push_outbox
       WHERE employee_id = v_me AND kind = 'test' AND created_at > now() - interval '10 minutes') >= 5 THEN
    RAISE EXCEPTION 'chat: too many test notifications, wait a few minutes' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO chat.push_outbox (employee_id, kind) VALUES (v_me, 'test');
  PERFORM chat._push_kick();
  RETURN v_devices;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Queueing (runs inside the transaction that saves the message)
-- ─────────────────────────────────────────────────────────────────────────────

-- Pokes the edge function. Never raises.
CREATE OR REPLACE FUNCTION chat._push_kick()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_key text;
BEGIN
  IF chat._setting('push_enabled', 'true') <> 'true'::jsonb THEN RETURN; END IF;
  SELECT s.decrypted_secret INTO v_key
    FROM vault.decrypted_secrets s
   WHERE s.name IN ('chat_service_role_key', 'gie_service_role_key')
   ORDER BY (s.name = 'chat_service_role_key') DESC LIMIT 1;
  IF v_key IS NULL THEN RETURN; END IF;
  PERFORM net.http_post(
    url := chat._setting('push_url', '"https://api.hagerstone.com/functions/v1/chat-push"') #>> '{}',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
    body := '{}'::jsonb,
    timeout_milliseconds := 20000);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat push kick failed: %', SQLERRM;
END $$;

-- One outbox row for every person who should hear about this message:
-- active members other than the sender who have at least one device, and whose
-- chat is not muted or archived (a mention or @all gets through a mute). Never a person
-- the lock keeps out: they may have set up their phone already, but cannot open the chat.
CREATE OR REPLACE FUNCTION chat._queue_push(msg chat.messages)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n int;
BEGIN
  IF msg.kind = 'system' OR msg.deleted_at IS NOT NULL THEN RETURN; END IF;
  -- The line a finished call leaves in the chat: only a missed call is news.
  IF msg.kind = 'call' AND COALESCE(msg.meta #>> '{call,outcome}', '') NOT IN ('missed', 'busy') THEN RETURN; END IF;
  INSERT INTO chat.push_outbox (employee_id, conversation_id, message_id, seq)
  SELECT m.employee_id, msg.conversation_id, msg.id, msg.seq
    FROM chat.members m
    JOIN public.employees e ON e.id = m.employee_id AND e.is_active
   WHERE m.conversation_id = msg.conversation_id
     AND m.left_at IS NULL
     AND m.employee_id IS DISTINCT FROM msg.sender_id
     AND EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = m.employee_id)
     AND chat._allowed(m.employee_id)
     AND ((NOT m.archived AND (m.muted_until IS NULL OR m.muted_until < now()))
          OR msg.mention_all
          OR EXISTS (SELECT 1 FROM chat.mentions x
                      WHERE x.message_id = msg.id AND x.employee_id = m.employee_id));
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN PERFORM chat._push_kick(); END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat push queue failed: %', SQLERRM;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Edge function side (service role only)
-- ─────────────────────────────────────────────────────────────────────────────

-- The one line shown for a message in a notification.
CREATE OR REPLACE FUNCTION chat._preview(msg chat.messages)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_body text := NULLIF(btrim(COALESCE(msg.body, '')), '');
  v_name text;
  v_text text;
BEGIN
  IF msg.kind = 'file' THEN
    SELECT a.file_name INTO v_name FROM chat.attachments a WHERE a.message_id = msg.id ORDER BY a.position LIMIT 1;
  END IF;
  v_text := CASE msg.kind
    WHEN 'image' THEN U&'\+01F4F7 ' || COALESCE(v_body, 'Photo')
    WHEN 'video' THEN U&'\+01F3A5 ' || COALESCE(v_body, 'Video')
    WHEN 'audio' THEN U&'\+01F3A4 Voice message'
    WHEN 'file'  THEN U&'\+01F4C4 ' || COALESCE(v_body, v_name, 'Document')
    WHEN 'poll'  THEN U&'\+01F4CA ' || COALESCE(v_body, 'Poll')
    WHEN 'call'  THEN U&'\+01F4DE ' || COALESCE(v_body, 'Call')
    ELSE COALESCE(v_body, 'New message') END;
  v_text := regexp_replace(v_text, '\s+', ' ', 'g');
  IF length(v_text) > 160 THEN v_text := left(v_text, 159) || U&'\2026'; END IF;
  RETURN v_text;
END $$;

CREATE OR REPLACE FUNCTION chat._push_config()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'enabled', chat._setting('push_enabled', 'true'),
    'subject', chat._setting('push_subject', '"https://hub.hagerstone.com"'),
    'public_key', chat._setting('vapid_public_key', 'null'),
    'private_jwk', (SELECT s.decrypted_secret FROM vault.decrypted_secrets s
                     WHERE s.name = 'chat_vapid_private_jwk' LIMIT 1))
$$;

-- Hands out notifications that are due. A row handed out is hidden for a while
-- (30 s, 1 min, 2 min, …), so if the function dies mid-way it comes back by
-- itself. Rows that no longer need a notification (already read, deleted, the
-- person left, no device) are closed here and not returned.
CREATE OR REPLACE FUNCTION chat._push_claim(p_limit int DEFAULT 50)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  o chat.push_outbox;
  msg chat.messages;
  c chat.conversations;
  mem chat.members;
  v_out jsonb := '[]'::jsonb;
  v_subs jsonb;
  v_skip text;
  v_sender text;
  v_title text;
  v_body text;
  v_unread int;
  v_call record;
BEGIN
  FOR o IN
    UPDATE chat.push_outbox u
       SET attempts = u.attempts + 1,
           next_try_at = now() + make_interval(secs => 30 * power(2, LEAST(u.attempts, 6))::int)
     WHERE u.id IN (SELECT d.id FROM chat.push_outbox d
                     WHERE d.state = 'pending' AND d.next_try_at <= now()
                     ORDER BY d.id LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200))
                       FOR UPDATE SKIP LOCKED)
    RETURNING u.*
  LOOP
    v_skip := NULL;
    msg := NULL;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', s.id, 'endpoint', s.endpoint,
                                                 'p256dh', s.p256dh, 'auth', s.auth)), '[]'::jsonb)
      INTO v_subs
      FROM chat.push_subscriptions s
      JOIN public.employees e ON e.id = s.employee_id AND e.is_active
     WHERE s.employee_id = o.employee_id;

    IF jsonb_array_length(v_subs) = 0 THEN
      v_skip := 'no device';
    ELSIF o.kind = 'test' THEN
      v_title := 'Hagerstone';
      v_body := 'Notifications are working on this device.';
    ELSIF o.kind = 'call' THEN
      -- "X is calling": only while it still rings. (chat.calls comes from chat_12_calls.sql.)
      SELECT k.status, k.created_at, e.name INTO v_call
        FROM chat.calls k LEFT JOIN public.employees e ON e.id = k.caller_id
       WHERE k.id = o.call_id;
      IF v_call.status IS DISTINCT FROM 'ringing' OR v_call.created_at < now() - interval '2 minutes' THEN
        v_skip := 'call is over';
      ELSE
        v_title := COALESCE(v_call.name, 'Hagerstone');
        v_body := U&'\+01F4DE Incoming voice call';
      END IF;
    ELSE
      SELECT * INTO msg FROM chat.messages WHERE id = o.message_id;
      SELECT * INTO c FROM chat.conversations WHERE id = o.conversation_id;
      SELECT * INTO mem FROM chat.members
       WHERE conversation_id = o.conversation_id AND employee_id = o.employee_id;
      IF msg.id IS NULL OR c.id IS NULL OR mem.employee_id IS NULL THEN v_skip := 'gone';
      ELSIF msg.deleted_at IS NOT NULL THEN v_skip := 'deleted';
      ELSIF mem.left_at IS NOT NULL THEN v_skip := 'left';
      ELSIF mem.last_read_seq >= msg.seq THEN v_skip := 'already read';
      ELSIF msg.seq <= mem.history_from_seq THEN v_skip := 'before history';
      ELSE
        v_sender := COALESCE((SELECT e.name FROM public.employees e WHERE e.id = msg.sender_id),
                             msg.bot_name, 'Hagerstone');
        IF c.type = 'dm' THEN
          v_title := v_sender;
          v_body := chat._preview(msg);
        ELSE
          v_title := COALESCE(NULLIF(c.title, ''), 'Group');
          v_body := split_part(v_sender, ' ', 1) || ': ' || chat._preview(msg);
        END IF;
      END IF;
    END IF;

    IF v_skip IS NOT NULL THEN
      UPDATE chat.push_outbox SET state = 'skipped', done_at = now(), note = v_skip WHERE id = o.id;
      CONTINUE;
    END IF;

    -- Number for the app icon: everything this person has not read yet.
    SELECT count(*) INTO v_unread
      FROM chat.members m
      JOIN chat.messages x ON x.conversation_id = m.conversation_id
                          AND x.seq > GREATEST(m.last_read_seq, m.history_from_seq, m.cleared_before_seq)
     WHERE m.employee_id = o.employee_id AND m.left_at IS NULL
       AND x.sender_id IS DISTINCT FROM o.employee_id
       AND x.kind <> 'system' AND x.deleted_at IS NULL
       AND chat._allowed(o.employee_id); -- locked out of chat: no number they could not clear

    v_out := v_out || jsonb_build_object(
      'id', o.id,
      'subs', v_subs,
      'payload', jsonb_build_object(
        'kind', o.kind,
        'title', left(v_title, 80),
        'body', v_body,
        'tag', COALESCE(o.conversation_id::text, 'test'),
        'url', CASE WHEN o.conversation_id IS NOT NULL THEN '/chat/' || o.conversation_id::text ELSE '/chat' END,
        'conversation', o.conversation_id,
        'message', o.message_id,
        'call', o.call_id,
        'badge', v_unread,
        'ts', (extract(epoch FROM COALESCE(msg.created_at, now())) * 1000)::bigint));
  END LOOP;
  RETURN v_out;
END $$;

-- Results from the edge function:
--   [{ "id": <outbox id>, "ok": true|false, "note": "...",
--      "ok_subs": [uuid…], "gone_subs": [uuid…], "failed_subs": [uuid…] }]
-- ok = at least one device took it. A device the push service says is gone is
-- removed. After 6 tries a row is closed as failed.
CREATE OR REPLACE FUNCTION chat._push_done(p_results jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r jsonb;
BEGIN
  IF p_results IS NULL OR jsonb_typeof(p_results) <> 'array' THEN RETURN; END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(p_results) LOOP
    DELETE FROM chat.push_subscriptions
     WHERE id IN (SELECT (jsonb_array_elements_text(COALESCE(r->'gone_subs', '[]'::jsonb)))::uuid);
    UPDATE chat.push_subscriptions SET last_ok_at = now(), fail_count = 0
     WHERE id IN (SELECT (jsonb_array_elements_text(COALESCE(r->'ok_subs', '[]'::jsonb)))::uuid);
    UPDATE chat.push_subscriptions SET fail_count = fail_count + 1
     WHERE id IN (SELECT (jsonb_array_elements_text(COALESCE(r->'failed_subs', '[]'::jsonb)))::uuid);

    IF COALESCE((r->>'ok')::boolean, false) THEN
      UPDATE chat.push_outbox SET state = 'sent', done_at = now(), note = left(r->>'note', 300)
       WHERE id = (r->>'id')::bigint AND state = 'pending';
    ELSE
      UPDATE chat.push_outbox o
         SET state = CASE
                       WHEN NOT EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = o.employee_id)
                         THEN 'skipped'
                       WHEN o.attempts >= 6 THEN 'failed'
                       ELSE 'pending' END,
             done_at = CASE
                       WHEN o.attempts >= 6
                         OR NOT EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = o.employee_id)
                         THEN now() END,
             note = left(r->>'note', 300)
       WHERE o.id = (r->>'id')::bigint AND o.state = 'pending';
    END IF;
  END LOOP;
END $$;

-- Every minute: retry what is due, close what was tried too often, tidy up.
CREATE OR REPLACE FUNCTION chat._push_sweep()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE chat.push_outbox SET state = 'failed', done_at = now(), note = COALESCE(note, 'gave up')
   WHERE state = 'pending' AND (attempts >= 6 OR created_at < now() - interval '6 hours');
  DELETE FROM chat.push_outbox
   WHERE state IN ('sent', 'skipped') AND done_at < now() - interval '7 days';
  DELETE FROM chat.push_outbox
   WHERE state = 'failed' AND done_at < now() - interval '30 days';
  IF EXISTS (SELECT 1 FROM chat.push_outbox WHERE state = 'pending' AND next_try_at <= now()) THEN
    PERFORM chat._push_kick();
  END IF;
  -- The chat jobs run every minute or two; do not let their run history pile up.
  IF extract(minute FROM now())::int = 7 THEN
    BEGIN
      DELETE FROM cron.job_run_details d
       USING cron.job j
       WHERE j.jobid = d.jobid AND j.jobname LIKE 'chat-%' AND d.end_time < now() - interval '2 days';
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-push-sweep') THEN
    PERFORM cron.unschedule('chat-push-sweep');
  END IF;
  PERFORM cron.schedule('chat-push-sweep', '* * * * *', 'SELECT chat._push_sweep()');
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
