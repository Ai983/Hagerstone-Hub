-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat: work features
--   forward · pin · acknowledge · polls · scheduled messages · message to task ·
--   link previews · bot door · WhatsApp nudge · health panel
--
-- Apply after chat_01 … chat_07 (tables are in chat_01_schema.sql).
-- Same rules as the rest of chat: the browser calls functions only, every
-- function is SECURITY DEFINER with an empty search_path, and a name that starts
-- with "_" is internal (service role only).
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO chat.settings (key, value) VALUES
  ('functions_url',            '"https://api.hagerstone.com/functions/v1"'),
  ('hub_url',                  '"https://hub.hagerstone.com"'),
  ('link_previews',            'true'),
  ('max_scheduled_per_person', '50')
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────────
-- Helpers
-- ─────────────────────────────────────────────────────────────────────────────

-- Calls one of our own edge functions in the background (after this transaction
-- commits). Never raises: a failed call must not undo a message.
CREATE OR REPLACE FUNCTION chat._call_function(p_name text, p_body jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_key text;
BEGIN
  SELECT s.decrypted_secret INTO v_key
    FROM vault.decrypted_secrets s
   WHERE s.name IN ('chat_service_role_key', 'gie_service_role_key')
   ORDER BY (s.name = 'chat_service_role_key') DESC LIMIT 1;
  IF v_key IS NULL THEN RETURN; END IF;
  PERFORM net.http_post(
    url := rtrim(chat._setting('functions_url', '"https://api.hagerstone.com/functions/v1"') #>> '{}', '/') || '/' || p_name,
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
    body := COALESCE(p_body, '{}'::jsonb),
    timeout_milliseconds := 20000);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat: call to % failed: %', p_name, SQLERRM;
END $$;

-- Raises unless this person may post in this chat right now. Returns the chat.
CREATE OR REPLACE FUNCTION chat._require_can_post(p_conv uuid, p_me uuid)
RETURNS chat.conversations LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE c chat.conversations;
BEGIN
  SELECT * INTO c FROM chat.conversations WHERE id = p_conv;
  IF NOT FOUND OR NOT chat._is_active_member(p_conv, p_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  IF c.only_admins_post AND NOT chat._can_manage(p_conv, p_me) THEN
    RAISE EXCEPTION 'chat: only admins can send messages in this group' USING ERRCODE = '42501';
  END IF;
  RETURN c;
END $$;

-- The same send speed limit as send_message.
CREATE OR REPLACE FUNCTION chat._require_rate(p_me uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF (SELECT count(*) FROM chat.messages m
       WHERE m.sender_id = p_me AND m.created_at > now() - interval '10 seconds')
     >= (chat._setting('rate_limit_per_10s', '30') #>> '{}')::int THEN
    RAISE EXCEPTION 'chat: you are sending too fast, wait a few seconds' USING ERRCODE = 'P0001';
  END IF;
END $$;

-- Tell everyone in the chat that one message changed (votes, acknowledgements …).
CREATE OR REPLACE FUNCTION chat._message_changed(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE msg chat.messages; j jsonb;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  j := chat._msg_json(msg);
  PERFORM chat._fanout(msg.conversation_id, 'message_updated', jsonb_build_object('message', j));
  RETURN j;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Forward
-- ─────────────────────────────────────────────────────────────────────────────
-- Copies one message into up to 5 chats. p_ids are the new message ids made on
-- the device (one per chat), so a retry never forwards twice. Files are not
-- copied: the new message points at the same stored file.
CREATE OR REPLACE FUNCTION chat.forward_message(p_message uuid, p_conversations uuid[], p_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  src chat.messages;
  msg chat.messages;
  v_atts jsonb;
  v_out jsonb := '[]'::jsonb;
  n int := COALESCE(array_length(p_conversations, 1), 0);
  i int;
BEGIN
  PERFORM chat._require_writable();
  IF n < 1 OR n > 5 OR COALESCE(array_length(p_ids, 1), 0) <> n
     OR (SELECT count(DISTINCT x) FROM unnest(p_conversations) x) <> n
     OR (SELECT count(DISTINCT x) FROM unnest(p_ids) x) <> n THEN
    RAISE EXCEPTION 'chat: choose 1 to 5 chats' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO src FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF src.deleted_at IS NOT NULL OR src.kind NOT IN ('text','image','video','file','audio') THEN
    RAISE EXCEPTION 'chat: this message cannot be forwarded' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
           'path', a.storage_path, 'name', a.file_name, 'mime', a.mime_type, 'size', a.size_bytes,
           'w', a.width, 'h', a.height, 'ms', a.duration_ms, 'thumb', a.thumb, 'wave', a.waveform)
         ORDER BY a.position)
    INTO v_atts FROM chat.attachments a WHERE a.message_id = src.id;

  PERFORM chat._require_rate(v_me);
  FOR i IN 1..n LOOP
    SELECT * INTO msg FROM chat.messages WHERE id = p_ids[i];
    IF FOUND THEN                                  -- a retry: already forwarded here
      IF msg.sender_id IS DISTINCT FROM v_me OR msg.conversation_id <> p_conversations[i] THEN
        RAISE EXCEPTION 'chat: message id already used' USING ERRCODE = '23505';
      END IF;
    ELSE
      PERFORM chat._require_can_post(p_conversations[i], v_me);
      msg := chat._insert_message(p_ids[i], p_conversations[i], v_me, src.kind, src.body, NULL, NULL, false,
                                  v_atts, true, '{}'::jsonb, NULL, now());
    END IF;
    v_out := v_out || jsonb_build_array(chat._msg_json(msg));
  END LOOP;
  RETURN v_out;
END $$;

-- The ids of the messages I have starred (to show the star on them).
CREATE OR REPLACE FUNCTION chat.starred_ids()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_agg(s.message_id), '[]'::jsonb) FROM chat.starred s WHERE s.employee_id = chat._me()
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Pin (one pinned message per chat, shown under the chat header)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.pin_message(p_message uuid, p_on boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF msg.deleted_at IS NOT NULL OR msg.kind IN ('system','call') THEN
    RAISE EXCEPTION 'chat: this message cannot be pinned' USING ERRCODE = '42501';
  END IF;
  PERFORM chat._require_can_post(msg.conversation_id, v_me);

  IF COALESCE(p_on, true) THEN
    UPDATE chat.conversations
       SET pinned_message_id = p_message, pinned_by = v_me, pinned_at = now(), updated_at = now()
     WHERE id = msg.conversation_id AND pinned_message_id IS DISTINCT FROM p_message;
    IF FOUND THEN
      PERFORM chat._system_message(msg.conversation_id, v_me, 'message_pinned', jsonb_build_object('message_id', p_message));
    END IF;
  ELSE
    UPDATE chat.conversations
       SET pinned_message_id = NULL, pinned_by = NULL, pinned_at = NULL, updated_at = now()
     WHERE id = msg.conversation_id AND pinned_message_id = p_message;
    IF FOUND THEN
      PERFORM chat._system_message(msg.conversation_id, v_me, 'message_unpinned', '{}'::jsonb);
    END IF;
  END IF;
  PERFORM chat._fanout(msg.conversation_id, 'conversation',
                       jsonb_build_object('conversation_id', msg.conversation_id, 'reason', 'details'));
  RETURN chat._conv_json(msg.conversation_id, v_me);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Acknowledge
-- ─────────────────────────────────────────────────────────────────────────────
-- Who still has to acknowledge: current members who can see the message, other
-- than its sender and the person who asked.
CREATE OR REPLACE FUNCTION chat._ack_pending(msg chat.messages)
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(array_agg(m.employee_id ORDER BY e.name), '{}'::uuid[])
    FROM chat.members m
    JOIN public.employees e ON e.id = m.employee_id AND e.is_active
   WHERE m.conversation_id = msg.conversation_id
     AND m.left_at IS NULL
     AND msg.seq > m.history_from_seq
     AND m.employee_id IS DISTINCT FROM msg.sender_id
     AND m.employee_id::text IS DISTINCT FROM (msg.meta #>> '{ack,by}')
     AND NOT EXISTS (SELECT 1 FROM chat.acks k WHERE k.message_id = msg.id AND k.employee_id = m.employee_id)
$$;

-- The work tools (ask to acknowledge, make a poll, make a task from a message) are for
-- superadmins and chat admins only (owner's decision, 28 Dec 2026). Everyone can still
-- acknowledge, vote and see the result.
CREATE OR REPLACE FUNCTION chat._work_tools(p_me uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._role_of(p_me) IN ('superadmin', 'admin')
$$;

-- May this person run the acknowledgement on this message (ask, remind, stop)?
-- A superadmin or chat admin who is in the chat, whoever wrote the message.
CREATE OR REPLACE FUNCTION chat._ack_owner(msg chat.messages, p_me uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(
           chat._work_tools(p_me)
           AND (chat._is_active_member(msg.conversation_id, p_me) OR chat._can_manage(msg.conversation_id, p_me)), false)
$$;

-- Mark a message "please acknowledge" (or take the mark off).
CREATE OR REPLACE FUNCTION chat.request_ack(p_message uuid, p_on boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO msg FROM chat.messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF msg.deleted_at IS NOT NULL OR msg.kind IN ('system','call') THEN
    RAISE EXCEPTION 'chat: this message cannot be acknowledged' USING ERRCODE = '42501';
  END IF;
  IF NOT chat._ack_owner(msg, v_me) THEN
    RAISE EXCEPTION 'chat: only a superadmin can ask for acknowledgement' USING ERRCODE = '42501';
  END IF;
  IF COALESCE(p_on, true) THEN
    IF NOT msg.meta ? 'ack' THEN
      UPDATE chat.messages
         SET meta = meta || jsonb_build_object('ack', jsonb_build_object('by', v_me, 'at', now()))
       WHERE id = p_message;
    END IF;
  ELSE
    UPDATE chat.messages SET meta = meta - 'ack' WHERE id = p_message;
  END IF;
  RETURN chat._message_changed(p_message);
END $$;

CREATE OR REPLACE FUNCTION chat.ack_message(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR msg.deleted_at IS NOT NULL OR NOT msg.meta ? 'ack' OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: there is nothing to acknowledge here' USING ERRCODE = 'P0002';
  END IF;
  IF NOT chat._is_active_member(msg.conversation_id, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  IF msg.sender_id IS NOT DISTINCT FROM v_me THEN
    RAISE EXCEPTION 'chat: this is your own message' USING ERRCODE = '42501';
  END IF;
  INSERT INTO chat.acks (message_id, employee_id) VALUES (p_message, v_me) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN chat._msg_json(msg); END IF;
  RETURN chat._message_changed(p_message);
END $$;

-- Who has acknowledged (with the time) and who has not.
CREATE OR REPLACE FUNCTION chat.ack_status(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR msg.deleted_at IS NOT NULL OR NOT msg.meta ? 'ack' OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object(
    'acked', COALESCE((SELECT jsonb_agg(jsonb_build_object('employee_id', k.employee_id, 'at', k.acked_at) ORDER BY k.acked_at)
                         FROM chat.acks k WHERE k.message_id = p_message), '[]'::jsonb),
    'pending', to_jsonb(chat._ack_pending(msg)),
    'can_remind', chat._ack_owner(msg, v_me),
    'reminded_at', msg.meta #>> '{ack,reminded_at}');
END $$;

-- "Remind the rest": one message in the chat that @mentions everyone who has
-- not acknowledged yet (so it notifies them even if the chat is muted).
-- At most once every 30 minutes per message.
CREATE OR REPLACE FUNCTION chat.ack_remind(p_message uuid, p_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages; v_pending uuid[]; v_new chat.messages;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO v_new FROM chat.messages WHERE id = p_id;
  IF FOUND THEN                                    -- a retry
    IF v_new.sender_id IS DISTINCT FROM v_me THEN
      RAISE EXCEPTION 'chat: message id already used' USING ERRCODE = '23505';
    END IF;
    RETURN chat._msg_json(v_new);
  END IF;
  SELECT * INTO msg FROM chat.messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND OR msg.deleted_at IS NOT NULL OR NOT msg.meta ? 'ack' OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT chat._ack_owner(msg, v_me) THEN
    RAISE EXCEPTION 'chat: only a superadmin can send a reminder' USING ERRCODE = '42501';
  END IF;
  PERFORM chat._require_can_post(msg.conversation_id, v_me);
  v_pending := chat._ack_pending(msg);
  IF COALESCE(array_length(v_pending, 1), 0) = 0 THEN
    RAISE EXCEPTION 'chat: everyone has acknowledged' USING ERRCODE = 'P0001';
  END IF;
  IF (msg.meta #>> '{ack,reminded_at}')::timestamptz > now() - interval '30 minutes' THEN
    RAISE EXCEPTION 'chat: a reminder was sent a short while ago' USING ERRCODE = 'P0001';
  END IF;
  UPDATE chat.messages SET meta = jsonb_set(meta, '{ack,reminded_at}', to_jsonb(now())) WHERE id = p_message;
  v_new := chat._insert_message(p_id, msg.conversation_id, v_me, 'text',
                                'Reminder: please acknowledge the message above.', p_message, v_pending, false,
                                NULL, false, '{"ack_reminder": true}'::jsonb, NULL, now());
  RETURN chat._msg_json(v_new);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Polls
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.create_poll(
  p_id uuid, p_conversation uuid, p_question text, p_options text[], p_multi boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  msg chat.messages;
  v_q text := NULLIF(btrim(COALESCE(p_question, ''), E' \n\r\t'), '');
  v_opts text[];
BEGIN
  PERFORM chat._require_writable();
  IF p_id IS NULL THEN RAISE EXCEPTION 'chat: message id is required' USING ERRCODE = '22023'; END IF;
  SELECT * INTO msg FROM chat.messages WHERE id = p_id;
  IF FOUND THEN
    IF msg.sender_id IS DISTINCT FROM v_me OR msg.conversation_id <> p_conversation THEN
      RAISE EXCEPTION 'chat: message id already used' USING ERRCODE = '23505';
    END IF;
    RETURN chat._msg_json(msg);
  END IF;
  IF NOT chat._work_tools(v_me) THEN
    RAISE EXCEPTION 'chat: only a superadmin can make a poll' USING ERRCODE = '42501';
  END IF;
  PERFORM chat._require_can_post(p_conversation, v_me);

  SELECT array_agg(s.o ORDER BY s.ord) INTO v_opts
    FROM (SELECT btrim(t.x) AS o, min(t.ord) AS ord
            FROM unnest(p_options) WITH ORDINALITY AS t(x, ord)
           WHERE btrim(COALESCE(t.x, '')) <> ''
           GROUP BY btrim(t.x)) s;
  IF v_q IS NULL OR length(v_q) > 300 THEN
    RAISE EXCEPTION 'chat: write the question (up to 300 letters)' USING ERRCODE = '22023';
  END IF;
  IF COALESCE(array_length(v_opts, 1), 0) < 2 OR array_length(v_opts, 1) > 12 THEN
    RAISE EXCEPTION 'chat: a poll needs 2 to 12 different options' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_opts) o WHERE length(o) > 100) THEN
    RAISE EXCEPTION 'chat: an option is too long (up to 100 letters)' USING ERRCODE = '22023';
  END IF;
  PERFORM chat._require_rate(v_me);

  INSERT INTO chat.polls (message_id, options, multi) VALUES (p_id, to_jsonb(v_opts), COALESCE(p_multi, false));
  msg := chat._insert_message(p_id, p_conversation, v_me, 'poll', v_q, NULL, NULL, false, NULL, false,
                              '{}'::jsonb, NULL, now());
  RETURN chat._msg_json(msg);
END $$;

-- My vote: the full list of options I choose (empty list = take my vote back).
CREATE OR REPLACE FUNCTION chat.vote_poll(p_message uuid, p_options int[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages; p chat.polls; v_opts int[];
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR msg.kind <> 'poll' OR msg.deleted_at IS NOT NULL OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: poll not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT chat._is_active_member(msg.conversation_id, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO p FROM chat.polls WHERE message_id = p_message FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: poll not found' USING ERRCODE = 'P0002'; END IF;
  IF p.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat: this poll is closed' USING ERRCODE = 'P0001';
  END IF;
  SELECT COALESCE(array_agg(DISTINCT x), '{}'::int[]) INTO v_opts FROM unnest(COALESCE(p_options, '{}'::int[])) x;
  IF EXISTS (SELECT 1 FROM unnest(v_opts) x WHERE x IS NULL OR x < 0 OR x >= jsonb_array_length(p.options)) THEN
    RAISE EXCEPTION 'chat: no such option' USING ERRCODE = '22023';
  END IF;
  IF NOT p.multi AND COALESCE(array_length(v_opts, 1), 0) > 1 THEN
    RAISE EXCEPTION 'chat: choose one option' USING ERRCODE = '22023';
  END IF;
  DELETE FROM chat.poll_votes
   WHERE message_id = p_message AND employee_id = v_me AND NOT (option_idx = ANY (v_opts));
  INSERT INTO chat.poll_votes (message_id, option_idx, employee_id)
  SELECT p_message, x, v_me FROM unnest(v_opts) x
  ON CONFLICT DO NOTHING;
  RETURN chat._message_changed(p_message);
END $$;

-- Stop voting. The person who made the poll, or a group admin.
CREATE OR REPLACE FUNCTION chat.close_poll(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR msg.kind <> 'poll' OR msg.deleted_at IS NOT NULL OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: poll not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT COALESCE((msg.sender_id IS NOT DISTINCT FROM v_me AND chat._is_active_member(msg.conversation_id, v_me))
                  OR chat._can_manage(msg.conversation_id, v_me), false) THEN
    RAISE EXCEPTION 'chat: only the person who made the poll or a group admin can close it' USING ERRCODE = '42501';
  END IF;
  UPDATE chat.polls SET closed_at = now(), closed_by = v_me WHERE message_id = p_message AND closed_at IS NULL;
  RETURN chat._message_changed(p_message);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Scheduled messages
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._scheduled_json(s chat.scheduled_messages)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', s.id, 'conversation_id', s.conversation_id, 'body', s.body, 'send_at', s.send_at,
    'state', s.state, 'error', s.error, 'created_at', s.created_at,
    'mentions', COALESCE(to_jsonb(s.mentions), '[]'::jsonb), 'mention_all', s.mention_all)
$$;

CREATE OR REPLACE FUNCTION chat.schedule_message(
  p_conversation uuid, p_body text, p_send_at timestamptz,
  p_mentions uuid[] DEFAULT NULL, p_mention_all boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.conversations;
  v_body text := NULLIF(btrim(COALESCE(p_body, ''), E' \n\r\t'), '');
  s chat.scheduled_messages;
BEGIN
  PERFORM chat._require_writable();
  c := chat._require_can_post(p_conversation, v_me);
  IF v_body IS NULL THEN RAISE EXCEPTION 'chat: empty message' USING ERRCODE = '22023'; END IF;
  IF length(v_body) > (chat._setting('max_body_chars', '8000') #>> '{}')::int THEN
    RAISE EXCEPTION 'chat: message is too long' USING ERRCODE = '22001';
  END IF;
  IF p_send_at IS NULL OR p_send_at < now() + interval '1 minute' THEN
    RAISE EXCEPTION 'chat: choose a time at least a minute from now' USING ERRCODE = '22023';
  END IF;
  IF p_send_at > now() + interval '1 year' THEN
    RAISE EXCEPTION 'chat: choose a time within one year' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM chat.scheduled_messages x WHERE x.sender_id = v_me AND x.state = 'pending')
     >= (chat._setting('max_scheduled_per_person', '50') #>> '{}')::int THEN
    RAISE EXCEPTION 'chat: you have too many scheduled messages waiting' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO chat.scheduled_messages (conversation_id, sender_id, body, mentions, mention_all, send_at)
  VALUES (p_conversation, v_me, v_body, p_mentions, COALESCE(p_mention_all, false) AND c.type = 'group', p_send_at)
  RETURNING * INTO s;
  RETURN chat._scheduled_json(s);
END $$;

-- My waiting messages (and the ones that failed in the last 7 days).
CREATE OR REPLACE FUNCTION chat.list_scheduled(p_conversation uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_agg(chat._scheduled_json(s) ORDER BY s.send_at), '[]'::jsonb)
    FROM chat.scheduled_messages s
   WHERE s.sender_id = chat._me()
     AND (p_conversation IS NULL OR s.conversation_id = p_conversation)
     AND (s.state = 'pending' OR (s.state = 'failed' AND s.send_at > now() - interval '7 days'))
$$;

CREATE OR REPLACE FUNCTION chat.cancel_scheduled(p_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  UPDATE chat.scheduled_messages SET state = 'cancelled'
   WHERE id = p_id AND sender_id = v_me AND state IN ('pending', 'failed');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chat: scheduled message not found' USING ERRCODE = 'P0002';
  END IF;
END $$;

-- Runs every minute: sends what is due. The rules are checked again at send
-- time (still in the chat, still allowed to post, chat switched on).
CREATE OR REPLACE FUNCTION chat._send_scheduled()
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r chat.scheduled_messages; c chat.conversations; v_err text; n int := 0;
BEGIN
  IF chat._setting('mode', '"on"') #>> '{}' <> 'on' THEN
    -- Chat is off or read-only: wait, but not for ever.
    UPDATE chat.scheduled_messages SET state = 'failed', error = 'Chat was switched off at that time'
     WHERE state = 'pending' AND send_at < now() - interval '24 hours';
    RETURN 0;
  END IF;
  FOR r IN
    SELECT * FROM chat.scheduled_messages
     WHERE state = 'pending' AND send_at <= now()
     ORDER BY send_at LIMIT 200
     FOR UPDATE SKIP LOCKED
  LOOP
    v_err := NULL;
    BEGIN
      SELECT * INTO c FROM chat.conversations WHERE id = r.conversation_id;
      IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = r.sender_id AND e.is_active) THEN
        v_err := 'Your account is no longer active';
      ELSIF NOT chat._is_active_member(r.conversation_id, r.sender_id) THEN
        v_err := 'You are no longer in this chat';
      ELSIF c.only_admins_post AND NOT chat._can_manage(r.conversation_id, r.sender_id) THEN
        v_err := 'Only admins can send messages in this group';
      ELSE
        PERFORM chat._insert_message(r.id, r.conversation_id, r.sender_id, 'text', r.body, NULL, r.mentions,
                                     r.mention_all AND c.type = 'group', NULL, false,
                                     '{"scheduled": true}'::jsonb, NULL, NULL);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_err := left(SQLERRM, 300);
    END;
    UPDATE chat.scheduled_messages
       SET state = CASE WHEN v_err IS NULL THEN 'sent' ELSE 'failed' END,
           error = v_err,
           sent_message_id = CASE WHEN v_err IS NULL THEN r.id END
     WHERE id = r.id;
    PERFORM chat._send_to(r.sender_id, 'scheduled',
                          jsonb_build_object('id', r.id, 'conversation_id', r.conversation_id,
                                             'state', CASE WHEN v_err IS NULL THEN 'sent' ELSE 'failed' END,
                                             'error', v_err));
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Message to task
-- ─────────────────────────────────────────────────────────────────────────────
-- The task itself is made by the Hub's normal task screen (public.del_tasks,
-- with its own rules). This only puts a "Task created" mark on the message.
CREATE OR REPLACE FUNCTION chat.link_task(p_message uuid, p_task uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  v_uid uuid := (SELECT auth.uid());
  msg chat.messages;
  t record;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND OR msg.deleted_at IS NOT NULL OR msg.kind IN ('system','call') OR NOT chat._can_see(p_message, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF NOT chat._work_tools(v_me) THEN
    RAISE EXCEPTION 'chat: only a superadmin can make a task from a message' USING ERRCODE = '42501';
  END IF;
  SELECT d.id, d.title, d.assigned_to, d.assigned_by INTO t FROM public.del_tasks d WHERE d.id = p_task;
  IF NOT FOUND OR t.assigned_by IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'chat: task not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE chat.messages
     SET meta = meta || jsonb_build_object('task', jsonb_build_object(
           'id', t.id, 'title', left(t.title, 200),
           'to', (SELECT e.id FROM public.employees e WHERE e.auth_user_id = t.assigned_to LIMIT 1),
           'by', v_me, 'at', now()))
   WHERE id = p_message;
  RETURN chat._message_changed(p_message);
END $$;

-- What the Hub's task screen needs to know about the person a task is for: their
-- login id and team. (Staff cannot read other people's rows in public.employees.)
CREATE OR REPLACE FUNCTION chat.task_person(p_employee uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v jsonb;
BEGIN
  SELECT jsonb_build_object('uid', e.auth_user_id, 'role', e.role) INTO v
    FROM public.employees e
   WHERE e.id = p_employee AND e.is_active AND e.auth_user_id IS NOT NULL;
  IF v IS NULL THEN RAISE EXCEPTION 'chat: person not found' USING ERRCODE = 'P0002'; END IF;
  RETURN v;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Link previews (fetched by the server, never by the phone)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._first_url(p_body text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT NULLIF(left(regexp_replace((regexp_match(p_body, '(https?://[^\s<>"]+)', 'i'))[1],
                                    '[.,;:!?)\]}''>]+$', ''), 2000), '')
$$;

-- After a text message with a link is saved: ask the edge function for a preview.
CREATE OR REPLACE FUNCTION chat._link_kick(msg chat.messages)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF msg.kind = 'text' AND msg.sender_id IS NOT NULL AND msg.deleted_at IS NULL
     AND NOT msg.meta ? 'link'
     AND chat._first_url(msg.body) IS NOT NULL
     AND chat._setting('link_previews', 'true') = 'true'::jsonb THEN
    PERFORM chat._call_function('chat-link-preview', jsonb_build_object('message_id', msg.id));
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat link kick failed: %', SQLERRM;
END $$;

-- For the edge function: which address to fetch for this message (NULL = nothing to do).
CREATE OR REPLACE FUNCTION chat._link_job(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE msg chat.messages; v_url text;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR msg.deleted_at IS NOT NULL OR msg.kind <> 'text' OR msg.meta ? 'link'
     OR chat._setting('link_previews', 'true') <> 'true'::jsonb THEN
    RETURN NULL;
  END IF;
  v_url := chat._first_url(msg.body);
  IF v_url IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('message_id', msg.id, 'conversation_id', msg.conversation_id, 'url', v_url);
END $$;

-- For the edge function: save the preview on the message and tell the chat.
CREATE OR REPLACE FUNCTION chat._link_done(p_message uuid, p_link jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE msg chat.messages; v jsonb; v_img text := p_link->>'image';
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND OR msg.deleted_at IS NOT NULL OR msg.kind <> 'text'
     OR chat._first_url(msg.body) IS DISTINCT FROM (p_link->>'url')
     OR NULLIF(btrim(COALESCE(p_link->>'title', '')), '') IS NULL THEN
    RETURN;
  END IF;
  -- The picture, if any, must sit in this message's own folder.
  IF v_img IS NOT NULL AND v_img !~ ('^' || msg.conversation_id::text || '/' || msg.id::text || '/[^/]+$') THEN
    v_img := NULL;
  END IF;
  v := jsonb_strip_nulls(jsonb_build_object(
         'url', p_link->>'url',
         'title', left(btrim(p_link->>'title'), 200),
         'description', NULLIF(left(btrim(COALESCE(p_link->>'description', '')), 300), ''),
         'site', NULLIF(left(btrim(COALESCE(p_link->>'site', '')), 80), ''),
         'image', v_img));
  UPDATE chat.messages SET meta = meta || jsonb_build_object('link', v) WHERE id = p_message;
  PERFORM chat._message_changed(p_message);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Bot door (Hub modules and n8n post alerts as "Hagerstone Bot")
-- ─────────────────────────────────────────────────────────────────────────────
-- A person's own alerts chat. Made the first time the bot writes to them.
-- Nobody else is in it and nobody else can read it (see chat._is_moderator).
CREATE OR REPLACE FUNCTION chat._bot_chat(p_employee uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  SELECT c.id INTO v_id FROM chat.conversations c WHERE c.origin = 'bot' AND c.origin_key = p_employee::text;
  IF v_id IS NULL THEN
    INSERT INTO chat.conversations (type, title, description, origin, origin_key, only_admins_post)
    VALUES ('group', 'Hagerstone Bot', 'Alerts from the Hub. Only the bot writes here.', 'bot', p_employee::text, true)
    ON CONFLICT (origin, origin_key) WHERE origin <> 'manual' DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      SELECT c.id INTO v_id FROM chat.conversations c WHERE c.origin = 'bot' AND c.origin_key = p_employee::text;
    END IF;
  END IF;
  INSERT INTO chat.members (conversation_id, employee_id, role)
  VALUES (v_id, p_employee, 'member')
  ON CONFLICT (conversation_id, employee_id) DO UPDATE SET left_at = NULL, left_seq = NULL;
  RETURN v_id;
END $$;

-- One bot message: to a person (their alerts chat) or to a group.
--   p_link  optional https address shown as a button under the text
--   p_id    optional id made by the caller, so a retry does not post twice
CREATE OR REPLACE FUNCTION chat._bot_post(
  p_employee uuid, p_conversation uuid, p_text text,
  p_link text DEFAULT NULL, p_link_label text DEFAULT NULL, p_bot text DEFAULT NULL, p_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_text text := NULLIF(btrim(COALESCE(p_text, ''), E' \n\r\t'), '');
  v_bot text := COALESCE(NULLIF(left(btrim(COALESCE(p_bot, '')), 40), ''), 'Hagerstone Bot');
  v_link text := NULLIF(btrim(COALESCE(p_link, '')), '');
  v_conv uuid;
  v_meta jsonb := '{}'::jsonb;
  msg chat.messages;
BEGIN
  IF chat._setting('mode', '"on"') #>> '{}' <> 'on' THEN
    RAISE EXCEPTION 'chat: chat is switched off or read-only' USING ERRCODE = 'P0001';
  END IF;
  IF v_text IS NULL OR length(v_text) > 4000 THEN
    RAISE EXCEPTION 'chat: text is required (up to 4000 letters)' USING ERRCODE = '22023';
  END IF;
  IF (p_employee IS NULL) = (p_conversation IS NULL) THEN
    RAISE EXCEPTION 'chat: give either a person or a group' USING ERRCODE = '22023';
  END IF;
  IF v_link IS NOT NULL THEN
    IF v_link !~ '^https://[^\s<>"]+$' OR length(v_link) > 1000 THEN
      RAISE EXCEPTION 'chat: the link must be an https address' USING ERRCODE = '22023';
    END IF;
    v_meta := jsonb_build_object('action', jsonb_build_object(
                'url', v_link, 'label', COALESCE(NULLIF(left(btrim(COALESCE(p_link_label, '')), 40), ''), 'Open')));
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO msg FROM chat.messages WHERE id = p_id;
    IF FOUND THEN
      IF msg.bot_name IS NULL THEN RAISE EXCEPTION 'chat: message id already used' USING ERRCODE = '23505'; END IF;
      RETURN chat._msg_json(msg);
    END IF;
  END IF;

  IF p_employee IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = p_employee AND e.is_active) THEN
      RAISE EXCEPTION 'chat: person not found' USING ERRCODE = 'P0002';
    END IF;
    v_conv := chat._bot_chat(p_employee);
  ELSE
    IF NOT EXISTS (SELECT 1 FROM chat.conversations c
                    WHERE c.id = p_conversation AND c.type = 'group' AND c.origin <> 'bot') THEN
      RAISE EXCEPTION 'chat: group not found' USING ERRCODE = 'P0002';
    END IF;
    v_conv := p_conversation;
  END IF;

  msg := chat._insert_message(COALESCE(p_id, gen_random_uuid()), v_conv, NULL, 'text', v_text, NULL, NULL, false,
                              NULL, false, v_meta, v_bot, now());
  RETURN chat._msg_json(msg);
END $$;

-- For the edge function: the secret a caller must send, and where groups are.
CREATE OR REPLACE FUNCTION chat._bot_config()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('secret',
    (SELECT s.decrypted_secret FROM vault.decrypted_secrets s WHERE s.name = 'chat_bot_secret' LIMIT 1))
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- WhatsApp nudge for unread @mentions, @all and private messages
-- ─────────────────────────────────────────────────────────────────────────────
-- Is a nudge allowed right now? (switched on, chat on, working hours in India)
CREATE OR REPLACE FUNCTION chat._nudge_open()
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  h jsonb := chat._setting('nudge_hours', '{"from": "09:30", "to": "19:00", "days": [1,2,3,4,5,6]}');
  t timestamp := now() AT TIME ZONE 'Asia/Kolkata';
BEGIN
  IF chat._setting('nudge_enabled', 'false') <> 'true'::jsonb
     OR chat._setting('mode', '"on"') #>> '{}' <> 'on' THEN
    RETURN false;
  END IF;
  RETURN (h->'days') @> to_jsonb(extract(isodow FROM t)::int)
     AND t::time >= (h->>'from')::time
     AND t::time <  (h->>'to')::time;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END $$;

-- Who is due a nudge:
--   * has an unread private message, @mention or @all from the last 24 hours,
--   * the oldest one they have not been nudged about is older than the wait
--     time (10 minutes),
--   * no nudge in the last hour,
--   * has a phone number.
-- A private chat the person has muted does not count; a mention always counts.
CREATE OR REPLACE FUNCTION chat._nudge_candidates()
RETURNS TABLE (employee_id uuid, phone text, name text, unread int, newest timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH q AS (
    SELECT mem.employee_id, m.created_at
      FROM chat.members mem
      JOIN chat.conversations c ON c.id = mem.conversation_id
      JOIN chat.messages m ON m.conversation_id = mem.conversation_id
                          AND m.seq > GREATEST(mem.last_read_seq, mem.history_from_seq, mem.cleared_before_seq)
     WHERE mem.left_at IS NULL
       AND m.sender_id IS NOT NULL AND m.sender_id <> mem.employee_id
       AND m.deleted_at IS NULL AND m.kind <> 'system'
       AND m.created_at > now() - interval '24 hours'
       AND ( (c.type = 'dm' AND (mem.muted_until IS NULL OR mem.muted_until < now()))
             OR m.mention_all
             OR EXISTS (SELECT 1 FROM chat.mentions x WHERE x.message_id = m.id AND x.employee_id = mem.employee_id) )
       AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = m.id AND h.employee_id = mem.employee_id)
  ), last AS (
    SELECT l.employee_id, max(l.created_at) AS at FROM chat.nudge_log l GROUP BY l.employee_id
  ), per AS (
    SELECT q.employee_id,
           count(*)::int AS unread,
           max(q.created_at) AS newest,
           min(q.created_at) FILTER (WHERE q.created_at > COALESCE(last.at, '-infinity'::timestamptz)) AS oldest_new,
           max(last.at) AS last_at
      FROM q LEFT JOIN last ON last.employee_id = q.employee_id
     GROUP BY q.employee_id
  )
  SELECT per.employee_id, e.phone, e.name, per.unread, per.newest
    FROM per
    JOIN public.employees e ON e.id = per.employee_id AND e.is_active
   WHERE length(regexp_replace(COALESCE(e.phone, ''), '\D', '', 'g')) >= 10
     AND chat._allowed(per.employee_id) -- never nudge someone who cannot open chat yet
     AND per.oldest_new < now() - make_interval(mins => GREATEST((chat._setting('nudge_after_minutes', '10') #>> '{}')::int, 1))
     AND (per.last_at IS NULL OR per.last_at < now() - interval '1 hour')
$$;

-- For the edge function: take the people to nudge now. Writing the log row here
-- is what stops a second nudge within the hour, even if two runs overlap.
CREATE OR REPLACE FUNCTION chat._nudge_claim(p_limit int DEFAULT 20)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v jsonb;
BEGIN
  IF NOT chat._nudge_open() THEN RETURN '[]'::jsonb; END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('chat.nudge')) THEN RETURN '[]'::jsonb; END IF;
  WITH c AS (
    SELECT * FROM chat._nudge_candidates() ORDER BY newest LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50)
  ), ins AS (
    INSERT INTO chat.nudge_log (employee_id, unread)
    SELECT c.employee_id, c.unread FROM c
    RETURNING id, employee_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', ins.id, 'employee_id', c.employee_id, 'phone', c.phone, 'name', c.name, 'unread', c.unread)), '[]'::jsonb)
    INTO v
    FROM ins JOIN c ON c.employee_id = ins.employee_id;
  RETURN v;
END $$;

-- For the edge function: what happened to each nudge. [{id, ok, note}]
CREATE OR REPLACE FUNCTION chat._nudge_done(p_results jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  UPDATE chat.nudge_log l
     SET ok = (r->>'ok')::boolean, note = left(r->>'note', 300)
    FROM jsonb_array_elements(COALESCE(p_results, '[]'::jsonb)) r
   WHERE l.id = (r->>'id')::bigint
$$;

-- Runs every 2 minutes: if anyone is due, wake the edge function that sends.
CREATE OR REPLACE FUNCTION chat._nudge_kick()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF chat._nudge_open() AND EXISTS (SELECT 1 FROM chat._nudge_candidates()) THEN
    PERFORM chat._call_function('chat-nudge', '{}'::jsonb);
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat nudge kick failed: %', SQLERRM;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Health panel
-- ─────────────────────────────────────────────────────────────────────────────
-- The app reports its own problems here (a send that failed for good, …).
-- Quietly ignored above 30 an hour per person.
CREATE OR REPLACE FUNCTION chat.report_error(p_kind text, p_detail text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat.me(); v_ua text;
BEGIN
  IF v_me IS NULL OR NULLIF(btrim(COALESCE(p_kind, '')), '') IS NULL THEN RETURN; END IF;
  IF (SELECT count(*) FROM chat.client_errors e
       WHERE e.employee_id = v_me AND e.created_at > now() - interval '1 hour') >= 30 THEN
    RETURN;
  END IF;
  BEGIN
    v_ua := current_setting('request.headers', true)::jsonb ->> 'user-agent';
  EXCEPTION WHEN OTHERS THEN v_ua := NULL;
  END;
  INSERT INTO chat.client_errors (employee_id, kind, detail, user_agent)
  VALUES (v_me, left(btrim(p_kind), 60), left(p_detail, 1000), left(v_ua, 300));
END $$;

CREATE OR REPLACE FUNCTION chat.admin_health()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._require_superadmin();
  v_day timestamptz := date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';
  v_cron jsonb := '[]'::jsonb;
BEGIN
  BEGIN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'job', j.jobname, 'schedule', j.schedule, 'active', j.active,
             'last_run', (SELECT max(d.start_time) FROM cron.job_run_details d WHERE d.jobid = j.jobid),
             'last_status', (SELECT d.status FROM cron.job_run_details d WHERE d.jobid = j.jobid
                              ORDER BY d.start_time DESC LIMIT 1),
             'failures_24h', (SELECT count(*) FROM cron.job_run_details d
                               WHERE d.jobid = j.jobid AND d.status = 'failed'
                                 AND d.start_time > now() - interval '24 hours')) ORDER BY j.jobname), '[]'::jsonb)
      INTO v_cron
      FROM cron.job j
     WHERE j.jobname LIKE 'chat-%' OR j.jobname = 'hub-location-purge';
  EXCEPTION WHEN OTHERS THEN v_cron := '[]'::jsonb;
  END;

  RETURN jsonb_build_object(
    'at', now(),
    'mode', chat._setting('mode', '"on"'),
    'messages_today', (SELECT count(*) FROM chat.messages m WHERE m.created_at >= v_day AND m.kind <> 'system'),
    'messages_7d', (SELECT count(*) FROM chat.messages m WHERE m.created_at > now() - interval '7 days' AND m.kind <> 'system'),
    'people_today', (SELECT count(DISTINCT m.sender_id) FROM chat.messages m WHERE m.created_at >= v_day AND m.sender_id IS NOT NULL),
    'people_total', (SELECT count(*) FROM public.employees e WHERE e.is_active),
    'people_with_devices', (SELECT count(DISTINCT s.employee_id) FROM chat.push_subscriptions s),
    'devices', (SELECT count(*) FROM chat.push_subscriptions),
    'push_24h', (SELECT jsonb_build_object(
                   'sent', count(*) FILTER (WHERE o.state = 'sent'),
                   'failed', count(*) FILTER (WHERE o.state = 'failed'),
                   'skipped', count(*) FILTER (WHERE o.state = 'skipped'),
                   'waiting', count(*) FILTER (WHERE o.state = 'pending'),
                   'stuck', count(*) FILTER (WHERE o.state = 'pending' AND o.created_at < now() - interval '5 minutes'))
                   FROM chat.push_outbox o WHERE o.created_at > now() - interval '24 hours'),
    'scheduled', (SELECT jsonb_build_object(
                    'waiting', count(*) FILTER (WHERE s.state = 'pending'),
                    'late', count(*) FILTER (WHERE s.state = 'pending' AND s.send_at < now() - interval '3 minutes'),
                    'failed_7d', count(*) FILTER (WHERE s.state = 'failed' AND s.send_at > now() - interval '7 days'))
                    FROM chat.scheduled_messages s),
    'nudges_24h', (SELECT jsonb_build_object(
                     'sent', count(*) FILTER (WHERE l.ok),
                     'failed', count(*) FILTER (WHERE l.ok IS NOT TRUE))
                     FROM chat.nudge_log l WHERE l.created_at > now() - interval '24 hours'),
    -- kinds that start with "info_" are notes, not problems (for example info_call: how a call sounded)
    'errors_24h', (SELECT count(*) FROM chat.client_errors e WHERE e.created_at > now() - interval '24 hours' AND e.kind NOT LIKE 'info\_%'),
    'errors_by_kind', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('kind', x.kind, 'count', x.n, 'people', x.people) ORDER BY x.n DESC)
          FROM (SELECT e.kind, count(*) AS n, count(DISTINCT e.employee_id) AS people
                  FROM chat.client_errors e WHERE e.created_at > now() - interval '24 hours' AND e.kind NOT LIKE 'info\_%'
                 GROUP BY e.kind) x), '[]'::jsonb),
    'errors_recent', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('at', x.created_at, 'kind', x.kind, 'detail', x.detail,
                                            'employee_id', x.employee_id, 'device', x.user_agent) ORDER BY x.created_at DESC)
          FROM (SELECT * FROM chat.client_errors e WHERE e.kind NOT LIKE 'info\_%' ORDER BY e.created_at DESC LIMIT 20) x), '[]'::jsonb),
    'jobs', v_cron,
    'files_bytes', (SELECT COALESCE(sum(x.size_bytes), 0)
                      FROM (SELECT DISTINCT ON (a.storage_path) a.size_bytes FROM chat.attachments a
                             ORDER BY a.storage_path) x),
    'database_bytes', pg_catalog.pg_database_size(pg_catalog.current_database()),
    -- measured on the server every 30 minutes (chat_10_disk.sql); null until the first report
    'disk', chat._setting('disk', 'null'));
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Jobs
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-scheduled') THEN
    PERFORM cron.unschedule('chat-scheduled');
  END IF;
  PERFORM cron.schedule('chat-scheduled', '* * * * *', 'SELECT chat._send_scheduled()');

  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-nudge') THEN
    PERFORM cron.unschedule('chat-nudge');
  END IF;
  PERFORM cron.schedule('chat-nudge', '*/2 * * * *', 'SELECT chat._nudge_kick()');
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
