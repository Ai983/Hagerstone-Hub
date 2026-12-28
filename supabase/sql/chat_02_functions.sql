-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 02: functions (the whole API)
-- ═════════════════════════════════════════════════════════════════════════════
-- Apply after chat_01_schema.sql, as role postgres. Safe to re-run.
--
-- Rules every function follows:
--   * SECURITY DEFINER + empty search_path, every name fully qualified.
--   * The caller is always worked out from the login token (chat.me()),
--     never taken from a parameter.
--   * Names starting with "_" are internal and are NOT granted to the browser.

-- ─────────────────────────────────────────────────────────────────────────────
-- Identity and roles
-- ─────────────────────────────────────────────────────────────────────────────
-- The lock: who may use chat at all. Setting 'access' is "everyone" or "pilot";
-- with "pilot" only the people listed in 'pilot_employees' get in. Anything
-- unexpected (a missing or odd value) counts as "pilot", so a mistake locks
-- people out and never lets them in.
CREATE OR REPLACE FUNCTION chat._allowed(p_emp uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_emp IS NOT NULL AND (
    COALESCE((SELECT s.value #>> '{}' FROM chat.settings s WHERE s.key = 'access'), 'pilot') = 'everyone'
    OR COALESCE((SELECT s.value FROM chat.settings s WHERE s.key = 'pilot_employees'), '[]'::jsonb) ? p_emp::text)
$$;

-- The signed-in person, or NULL. NULL also for a person the lock keeps out, so
-- every chat function, storage rule and live channel refuses them in one place.
CREATE OR REPLACE FUNCTION chat.me()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT e.id FROM public.employees e
   WHERE e.auth_user_id = (SELECT auth.uid()) AND e.is_active AND chat._allowed(e.id)
   ORDER BY e.created_at
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION chat._me()
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v uuid;
BEGIN
  v := chat.me();
  IF v IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.employees e WHERE e.auth_user_id = (SELECT auth.uid()) AND e.is_active) THEN
      RAISE EXCEPTION 'chat: chat is not switched on for you yet' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'chat: not signed in as an active employee' USING ERRCODE = '42501';
  END IF;
  RETURN v;
END $$;

-- Superadmins and chat admins are named one by one in chat.user_roles (Chat admin > Roles).
-- Since 28 Dec 2026 nobody gets a role from their Hub role any more: everyone else is a member.
CREATE OR REPLACE FUNCTION chat._role_of(p_emp uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(
    (SELECT ur.role FROM chat.user_roles ur
       JOIN public.employees e ON e.id = ur.employee_id AND e.is_active
      WHERE ur.employee_id = p_emp),
    (SELECT 'member' FROM public.employees e WHERE e.id = p_emp AND e.is_active),
    'none')
$$;

-- Superadmins and chat admins are group admin in every group they are in.
CREATE OR REPLACE FUNCTION chat._group_role_for(p_emp uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE WHEN chat._role_of(p_emp) IN ('superadmin','admin') THEN 'admin' ELSE 'member' END
$$;

CREATE OR REPLACE FUNCTION chat.my_role()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._role_of(chat.me())
$$;

CREATE OR REPLACE FUNCTION chat._setting(p_key text, p_default jsonb)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT s.value FROM chat.settings s WHERE s.key = p_key), p_default)
$$;

-- What the Hub asks once after sign-in: does this person get chat, and is their
-- location recorded? Never raises; anyone the lock keeps out gets false, false.
CREATE OR REPLACE FUNCTION chat.access()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'chat', chat.me() IS NOT NULL,
    'location', chat.me() IS NOT NULL AND chat._setting('location_enabled', 'true') <> 'false'::jsonb)
$$;

-- Raises unless chat is switched on for writing.
CREATE OR REPLACE FUNCTION chat._require_writable()
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF chat._setting('mode', '"on"') #>> '{}' <> 'on' THEN
    RAISE EXCEPTION 'chat: chat is read-only right now' USING ERRCODE = 'P0001';
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Access checks
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._is_active_member(p_conv uuid, p_me uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM chat.members m
                  WHERE m.conversation_id = p_conv AND m.employee_id = p_me AND m.left_at IS NULL)
$$;

-- Moderator = superadmin on any group, or on a private chat they have opened with audit_open().
-- A person's alerts chat with the bot counts as private.
CREATE OR REPLACE FUNCTION chat._is_moderator(p_conv uuid, p_me uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._role_of(p_me) = 'superadmin' AND (
           EXISTS (SELECT 1 FROM chat.conversations c WHERE c.id = p_conv AND c.type = 'group' AND c.origin <> 'bot')
        OR EXISTS (SELECT 1 FROM chat.audit_grants g
                    WHERE g.conversation_id = p_conv AND g.superadmin_id = p_me AND g.expires_at > now()))
$$;

CREATE OR REPLACE FUNCTION chat._can_read(p_conv uuid, p_me uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM chat.members m WHERE m.conversation_id = p_conv AND m.employee_id = p_me)
      OR chat._is_moderator(p_conv, p_me)
$$;

-- Can this person see this one message? (in the chat, inside the part of the
-- history they are allowed to see, and not deleted for them)
CREATE OR REPLACE FUNCTION chat._can_see(p_message uuid, p_me uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE m record; mem chat.members;
BEGIN
  SELECT x.conversation_id, x.seq INTO m FROM chat.messages x WHERE x.id = p_message;
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = p_message AND h.employee_id = p_me) THEN
    RETURN false;
  END IF;
  SELECT * INTO mem FROM chat.members WHERE conversation_id = m.conversation_id AND employee_id = p_me;
  IF NOT FOUND THEN RETURN chat._is_moderator(m.conversation_id, p_me); END IF;
  RETURN m.seq > GREATEST(mem.history_from_seq, mem.cleared_before_seq)
     AND (mem.left_seq IS NULL OR m.seq <= mem.left_seq);
END $$;

-- Can manage the group (add/remove people, rename): group admin or moderator.
CREATE OR REPLACE FUNCTION chat._can_manage(p_conv uuid, p_me uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._is_moderator(p_conv, p_me)
      OR EXISTS (SELECT 1 FROM chat.members m
                  WHERE m.conversation_id = p_conv AND m.employee_id = p_me
                    AND m.left_at IS NULL AND m.role = 'admin')
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Realtime fan-out
-- ─────────────────────────────────────────────────────────────────────────────
-- One private topic per person: chat:user:<auth uid>. realtime.send() writes to
-- realtime.messages; Realtime delivers it after this transaction commits.
CREATE OR REPLACE FUNCTION chat._send_to(p_emp uuid, p_event text, p_payload jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_uid uuid;
BEGIN
  SELECT e.auth_user_id INTO v_uid FROM public.employees e WHERE e.id = p_emp AND e.is_active;
  IF v_uid IS NOT NULL THEN
    PERFORM realtime.send(p_payload, p_event, 'chat:user:' || v_uid::text, true);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION chat._fanout(p_conv uuid, p_event text, p_payload jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT e.auth_user_id
      FROM chat.members m
      JOIN public.employees e ON e.id = m.employee_id AND e.is_active AND e.auth_user_id IS NOT NULL
     WHERE m.conversation_id = p_conv AND m.left_at IS NULL
  LOOP
    PERFORM realtime.send(p_payload, p_event, 'chat:user:' || r.auth_user_id::text, true);
  END LOOP;
END $$;

-- Used by the policy on realtime.messages for the per-chat typing channel
-- (topic chat:conv:<conversation id>).
CREATE OR REPLACE FUNCTION chat.rt_can_join(p_topic text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_conv uuid; v_me uuid;
BEGIN
  IF p_topic !~ '^chat:conv:[0-9a-f-]{36}$' THEN RETURN false; END IF;
  v_conv := substring(p_topic FROM 11)::uuid;
  v_me := chat.me();
  RETURN v_me IS NOT NULL AND chat._is_active_member(v_conv, v_me);
EXCEPTION WHEN others THEN
  RETURN false;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- JSON builders
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._msg_json(m chat.messages)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', m.id,
    'conversation_id', m.conversation_id,
    'seq', m.seq,
    'sender_id', m.sender_id,
    'bot', m.bot_name,
    'kind', m.kind,
    'body', CASE WHEN m.deleted_at IS NULL THEN m.body END,
    'reply_to', CASE WHEN m.reply_to_id IS NOT NULL AND m.deleted_at IS NULL THEN (
        SELECT jsonb_build_object(
                 'id', r.id, 'sender_id', r.sender_id, 'bot', r.bot_name, 'kind', r.kind,
                 'body', CASE WHEN r.deleted_at IS NULL THEN left(r.body, 240) END,
                 'deleted', r.deleted_at IS NOT NULL)
          FROM chat.messages r WHERE r.id = m.reply_to_id) END,
    'forwarded', m.forwarded,
    'mention_all', m.mention_all,
    'mentions', COALESCE((SELECT jsonb_agg(x.employee_id) FROM chat.mentions x WHERE x.message_id = m.id), '[]'::jsonb),
    'attachments', CASE WHEN m.deleted_at IS NULL THEN COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', a.id, 'path', a.storage_path, 'name', a.file_name, 'mime', a.mime_type,
                 'size', a.size_bytes, 'w', a.width, 'h', a.height, 'ms', a.duration_ms,
                 'thumb', a.thumb, 'wave', a.waveform) ORDER BY a.position)
          FROM chat.attachments a WHERE a.message_id = m.id), '[]'::jsonb) ELSE '[]'::jsonb END,
    'reactions', COALESCE((SELECT jsonb_agg(jsonb_build_object('e', r.emoji, 'by', r.employee_id) ORDER BY r.created_at)
                             FROM chat.reactions r WHERE r.message_id = m.id), '[]'::jsonb),
    'meta', CASE WHEN m.deleted_at IS NULL THEN m.meta ELSE '{}'::jsonb END,
    -- who has acknowledged, for a message that asks for it (meta.ack)
    'acks', CASE WHEN m.deleted_at IS NULL AND m.meta ? 'ack' THEN COALESCE((
        SELECT jsonb_agg(k.employee_id ORDER BY k.acked_at) FROM chat.acks k WHERE k.message_id = m.id), '[]'::jsonb) END,
    'poll', CASE WHEN m.kind = 'poll' AND m.deleted_at IS NULL THEN (
        SELECT jsonb_build_object(
                 'options', p.options, 'multi', p.multi, 'closed', p.closed_at IS NOT NULL,
                 'votes', COALESCE((SELECT jsonb_agg(jsonb_build_object('o', v.option_idx, 'by', v.employee_id) ORDER BY v.voted_at)
                                      FROM chat.poll_votes v WHERE v.message_id = m.id), '[]'::jsonb))
          FROM chat.polls p WHERE p.message_id = m.id) END,
    'created_at', m.created_at,
    'edited_at', m.edited_at,
    'edited_by_admin', m.edited_by IS NOT NULL AND m.edited_by IS DISTINCT FROM m.sender_id,
    'deleted', m.deleted_at IS NOT NULL,
    'deleted_by_admin', m.deleted_by IS NOT NULL AND m.deleted_by IS DISTINCT FROM m.sender_id)
$$;

-- One conversation as the caller sees it (title, unread, tick watermarks …).
CREATE OR REPLACE FUNCTION chat._conv_json(p_conv uuid, p_me uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  c chat.conversations;
  mem chat.members;
  v_other uuid;
  v_floor bigint;
  v_top bigint;
  v_last chat.messages;
  v_unread int := 0;
  v_mention boolean := false;
  v_others_read bigint;
  v_others_delivered bigint;
  v_count int;
BEGIN
  SELECT * INTO c FROM chat.conversations WHERE id = p_conv;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO mem FROM chat.members WHERE conversation_id = p_conv AND employee_id = p_me;

  IF c.type = 'dm' THEN
    SELECT m.employee_id INTO v_other FROM chat.members m
     WHERE m.conversation_id = p_conv AND m.employee_id <> p_me LIMIT 1;
    IF v_other IS NULL AND mem.employee_id IS NOT NULL THEN v_other := p_me; END IF;  -- chat with yourself
  END IF;

  v_floor := GREATEST(COALESCE(mem.history_from_seq, 0), COALESCE(mem.cleared_before_seq, 0));
  v_top   := COALESCE(mem.left_seq, c.last_seq);

  SELECT * INTO v_last FROM chat.messages m
   WHERE m.conversation_id = p_conv AND m.seq > v_floor AND m.seq <= v_top
     AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = m.id AND h.employee_id = p_me)
   ORDER BY m.seq DESC LIMIT 1;

  IF mem.employee_id IS NOT NULL AND mem.left_at IS NULL THEN
    SELECT count(*) INTO v_unread FROM chat.messages m
     WHERE m.conversation_id = p_conv
       AND m.seq > GREATEST(mem.last_read_seq, v_floor)
       AND m.sender_id IS DISTINCT FROM p_me
       AND m.kind <> 'system' AND m.deleted_at IS NULL;
    IF v_unread > 0 THEN
      SELECT EXISTS (
        SELECT 1 FROM chat.messages m
         WHERE m.conversation_id = p_conv AND m.seq > GREATEST(mem.last_read_seq, v_floor)
           AND m.sender_id IS DISTINCT FROM p_me AND m.deleted_at IS NULL
           AND (m.mention_all OR EXISTS (SELECT 1 FROM chat.mentions x
                                          WHERE x.message_id = m.id AND x.employee_id = p_me)))
        INTO v_mention;
    END IF;
  END IF;

  SELECT min(m.last_read_seq), min(m.last_delivered_seq), count(*)
    INTO v_others_read, v_others_delivered, v_count
    FROM chat.members m
    JOIN public.employees e ON e.id = m.employee_id AND e.is_active
   WHERE m.conversation_id = p_conv AND m.left_at IS NULL AND m.employee_id <> p_me;

  RETURN jsonb_build_object(
    'id', c.id,
    'type', c.type,
    'title', c.title,
    'description', c.description,
    'avatar_path', c.avatar_path,
    'origin', c.origin,
    'project_id', c.project_id,
    'team', c.team,
    'only_admins_post', c.only_admins_post,
    'created_by', c.created_by,
    'created_at', c.created_at,
    'other_id', v_other,
    'last_seq', v_top,
    'last_message_at', COALESCE(v_last.created_at, c.created_at),
    'last_message', CASE WHEN v_last.id IS NOT NULL THEN chat._msg_json(v_last) END,
    'member_count', v_count + CASE WHEN mem.employee_id IS NOT NULL AND mem.left_at IS NULL THEN 1 ELSE 0 END,
    'is_member', mem.employee_id IS NOT NULL AND mem.left_at IS NULL,
    'has_left', mem.left_at IS NOT NULL,
    'my_role', mem.role,
    'can_manage', chat._can_manage(p_conv, p_me),
    'history_from_seq', v_floor,
    'last_read_seq', COALESCE(mem.last_read_seq, 0),
    'muted_until', mem.muted_until,
    'pinned_at', mem.pinned_at,
    'pinned_message', (SELECT jsonb_build_object('id', pm.id, 'seq', pm.seq, 'kind', pm.kind, 'sender_id', pm.sender_id,
                                                 'bot', pm.bot_name, 'body', left(pm.body, 200))
                         FROM chat.messages pm
                        WHERE pm.id = c.pinned_message_id AND pm.deleted_at IS NULL AND pm.seq > v_floor AND pm.seq <= v_top),
    'archived', COALESCE(mem.archived, false),
    'unread', v_unread,
    'unread_mention', v_mention,
    -- Tick watermarks: my message with seq <= others_read_seq has blue ticks.
    'others_read_seq', COALESCE(v_others_read, 0),
    'others_delivered_seq', COALESCE(v_others_delivered, 0));
END $$;

-- Tells the senders of the messages just received/read that ticks changed,
-- and tells the reader's own other devices to clear the unread badge.
CREATE OR REPLACE FUNCTION chat._notify_receipt(p_conv uuid, p_me uuid, p_from_seq bigint, p_to_seq bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; v_read bigint; v_delivered bigint;
BEGIN
  FOR r IN
    SELECT DISTINCT m.sender_id FROM chat.messages m
     WHERE m.conversation_id = p_conv AND m.seq > p_from_seq AND m.seq <= p_to_seq
       AND m.sender_id IS NOT NULL AND m.sender_id <> p_me
  LOOP
    SELECT min(x.last_read_seq), min(x.last_delivered_seq) INTO v_read, v_delivered
      FROM chat.members x
      JOIN public.employees e ON e.id = x.employee_id AND e.is_active
     WHERE x.conversation_id = p_conv AND x.left_at IS NULL AND x.employee_id <> r.sender_id;
    PERFORM chat._send_to(r.sender_id, 'receipt', jsonb_build_object(
      'conversation_id', p_conv,
      'others_read_seq', COALESCE(v_read, 0),
      'others_delivered_seq', COALESCE(v_delivered, 0)));
  END LOOP;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Reading
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.bootstrap()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  RETURN jsonb_build_object(
    'me', v_me,
    'role', chat._role_of(v_me),
    'mode', chat._setting('mode', '"on"'),
    'edit_window_minutes', chat._setting('edit_window_minutes', '15'),
    'delete_window_hours', chat._setting('delete_window_hours', '48'),
    'max_body_chars', chat._setting('max_body_chars', '8000'),
    'max_file_mb', chat._setting('max_file_mb', '50'),
    'blocked_file_types', chat._setting('blocked_file_types', '[]'),
    'vapid_public_key', chat._setting('vapid_public_key', 'null'),
    'server_time', now(),
    'profile', (SELECT to_jsonb(p) FROM chat.profiles p WHERE p.employee_id = v_me));
END $$;

-- Everyone in the company, for the contact list and for showing names.
-- Inactive people are included (flagged) so old messages still show a name.
CREATE OR REPLACE FUNCTION chat.directory()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'id', e.id, 'name', e.name, 'designation', e.designation,
             'department', e.department, 'role', e.role, 'is_head', e.is_head,
             'active', e.is_active AND e.auth_user_id IS NOT NULL,
             'chat_role', chat._role_of(e.id),
             'avatar_path', p.avatar_path, 'about', p.about, 'last_seen_at', p.last_seen_at)
           ORDER BY e.name)
      FROM public.employees e
      LEFT JOIN chat.profiles p ON p.employee_id = e.id), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION chat.list_conversations()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(chat._conv_json(c.id, v_me))
      FROM chat.members m
      JOIN chat.conversations c ON c.id = m.conversation_id
     WHERE m.employee_id = v_me
       -- an empty private chat (opened but nothing sent) stays out of the list
       AND (c.type = 'group' OR c.last_seq > GREATEST(m.history_from_seq, m.cleared_before_seq))), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION chat.get_conversation(p_conversation uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  IF NOT chat._can_read(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  RETURN chat._conv_json(p_conversation, v_me);
END $$;

-- Messages, oldest first. p_before_seq pages back; p_after_seq fills a gap.
CREATE OR REPLACE FUNCTION chat.get_messages(
  p_conversation uuid,
  p_before_seq   bigint DEFAULT NULL,
  p_after_seq    bigint DEFAULT NULL,
  p_limit        int    DEFAULT 50)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  mem chat.members;
  v_floor bigint := 0;
  v_top bigint := NULL;
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
BEGIN
  IF NOT chat._can_read(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO mem FROM chat.members WHERE conversation_id = p_conversation AND employee_id = v_me;
  IF FOUND THEN
    v_floor := GREATEST(mem.history_from_seq, mem.cleared_before_seq);
    v_top := mem.left_seq;
  END IF;

  IF p_after_seq IS NOT NULL THEN
    RETURN COALESCE((
      SELECT jsonb_agg(chat._msg_json(m) ORDER BY m.seq) FROM chat.messages m
       WHERE m.id IN (
        SELECT x.id FROM chat.messages x
         WHERE x.conversation_id = p_conversation
           AND x.seq > GREATEST(p_after_seq, v_floor)
           AND (v_top IS NULL OR x.seq <= v_top)
           AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = x.id AND h.employee_id = v_me)
         ORDER BY x.seq ASC LIMIT v_limit)), '[]'::jsonb);
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(chat._msg_json(m) ORDER BY m.seq) FROM chat.messages m
     WHERE m.id IN (
      SELECT x.id FROM chat.messages x
       WHERE x.conversation_id = p_conversation
         AND x.seq > v_floor
         AND (v_top IS NULL OR x.seq <= v_top)
         AND (p_before_seq IS NULL OR x.seq < p_before_seq)
         AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = x.id AND h.employee_id = v_me)
       ORDER BY x.seq DESC LIMIT v_limit)), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION chat.group_info(p_conversation uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  IF NOT chat._can_read(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'conversation', chat._conv_json(p_conversation, v_me),
    'members', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'employee_id', m.employee_id, 'role', m.role, 'joined_at', m.joined_at)
             ORDER BY (m.role = 'admin') DESC, e.name)
        FROM chat.members m
        JOIN public.employees e ON e.id = m.employee_id AND e.is_active
       WHERE m.conversation_id = p_conversation AND m.left_at IS NULL), '[]'::jsonb));
END $$;

-- Who has received / read one of my messages, and when.
CREATE OR REPLACE FUNCTION chat.message_info(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002'; END IF;
  IF msg.sender_id IS DISTINCT FROM v_me AND NOT chat._is_moderator(msg.conversation_id, v_me) THEN
    RAISE EXCEPTION 'chat: only the sender can see message info' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
             'employee_id', m.employee_id,
             'delivered_at', (SELECT min(l.at) FROM chat.read_log l
                               WHERE l.conversation_id = msg.conversation_id AND l.employee_id = m.employee_id
                                 AND l.kind = 'delivered' AND l.upto_seq >= msg.seq),
             'read_at', (SELECT min(l.at) FROM chat.read_log l
                          WHERE l.conversation_id = msg.conversation_id AND l.employee_id = m.employee_id
                            AND l.kind = 'read' AND l.upto_seq >= msg.seq)))
      FROM chat.members m
      JOIN public.employees e ON e.id = m.employee_id AND e.is_active
     WHERE m.conversation_id = msg.conversation_id AND m.left_at IS NULL
       AND m.employee_id IS DISTINCT FROM msg.sender_id), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION chat.search_messages(p_query text, p_conversation uuid DEFAULT NULL, p_limit int DEFAULT 40)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v_q text := btrim(COALESCE(p_query, ''));
BEGIN
  IF length(v_q) < 2 THEN RETURN '[]'::jsonb; END IF;
  -- escape LIKE wildcards typed by the user
  v_q := replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_');
  RETURN COALESCE((
    SELECT jsonb_agg(chat._msg_json(m) ORDER BY m.created_at DESC) FROM chat.messages m
     WHERE m.id IN (
      SELECT x.id FROM chat.messages x
        JOIN chat.members mem ON mem.conversation_id = x.conversation_id AND mem.employee_id = v_me
       WHERE (p_conversation IS NULL OR x.conversation_id = p_conversation)
         AND x.deleted_at IS NULL AND x.kind <> 'system'
         AND x.body ILIKE '%' || v_q || '%'
         AND x.seq > GREATEST(mem.history_from_seq, mem.cleared_before_seq)
         AND (mem.left_seq IS NULL OR x.seq <= mem.left_seq)
         AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = x.id AND h.employee_id = v_me)
       ORDER BY x.created_at DESC
       LIMIT LEAST(GREATEST(COALESCE(p_limit, 40), 1), 100))), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION chat.starred_messages()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(chat._msg_json(m) ORDER BY s.created_at DESC)
      FROM chat.starred s
      JOIN chat.messages m ON m.id = s.message_id
     WHERE s.employee_id = v_me AND m.deleted_at IS NULL AND chat._can_see(m.id, v_me)), '[]'::jsonb);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Sending
-- ─────────────────────────────────────────────────────────────────────────────
-- Internal: adds a row with the next seq and tells every member.
CREATE OR REPLACE FUNCTION chat._insert_message(
  p_id uuid, p_conv uuid, p_sender uuid, p_kind text, p_body text,
  p_reply_to uuid, p_mentions uuid[], p_mention_all boolean,
  p_attachments jsonb, p_forwarded boolean, p_meta jsonb, p_bot text, p_client_ts timestamptz)
RETURNS chat.messages LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_seq bigint;
  msg chat.messages;
  a jsonb;
  i int := 0;
BEGIN
  -- Row lock on the conversation makes seq assignment strictly ordered.
  UPDATE chat.conversations
     SET last_seq = last_seq + 1, last_message_id = p_id, last_message_at = now(), updated_at = now()
   WHERE id = p_conv
   RETURNING last_seq INTO v_seq;

  INSERT INTO chat.messages (id, conversation_id, seq, sender_id, bot_name, kind, body, reply_to_id,
                             forwarded, mention_all, meta, client_ts)
  VALUES (p_id, p_conv, v_seq, p_sender, p_bot, p_kind, p_body, p_reply_to,
          COALESCE(p_forwarded, false), COALESCE(p_mention_all, false),
          COALESCE(p_meta, '{}'::jsonb), p_client_ts)
  RETURNING * INTO msg;

  IF p_mentions IS NOT NULL AND array_length(p_mentions, 1) > 0 THEN
    INSERT INTO chat.mentions (message_id, employee_id, conversation_id, seq)
    SELECT p_id, m.employee_id, p_conv, v_seq
      FROM chat.members m
     WHERE m.conversation_id = p_conv AND m.left_at IS NULL AND m.employee_id = ANY (p_mentions)
    ON CONFLICT DO NOTHING;
  END IF;

  IF p_attachments IS NOT NULL AND jsonb_typeof(p_attachments) = 'array' THEN
    FOR a IN SELECT * FROM jsonb_array_elements(p_attachments) LOOP
      INSERT INTO chat.attachments (message_id, conversation_id, position, storage_path, file_name, mime_type,
                                    size_bytes, width, height, duration_ms, thumb, waveform)
      VALUES (p_id, p_conv, i, a->>'path', a->>'name', a->>'mime',
              NULLIF(a->>'size', '')::bigint, NULLIF(a->>'w', '')::int, NULLIF(a->>'h', '')::int,
              NULLIF(a->>'ms', '')::int, a->>'thumb', a->'wave');
      i := i + 1;
    END LOOP;
  END IF;

  -- The sender has, by definition, received and read their own message.
  IF p_sender IS NOT NULL THEN
    UPDATE chat.members
       SET last_read_seq = GREATEST(last_read_seq, v_seq),
           last_delivered_seq = GREATEST(last_delivered_seq, v_seq)
     WHERE conversation_id = p_conv AND employee_id = p_sender;
  END IF;

  PERFORM chat._fanout(p_conv, 'message', jsonb_build_object('message', chat._msg_json(msg)));
  -- Phone/desktop notifications (chat_07_push.sql). Never raises.
  PERFORM chat._queue_push(msg);
  PERFORM chat._link_kick(msg);
  RETURN msg;
END $$;

CREATE OR REPLACE FUNCTION chat._system_message(p_conv uuid, p_actor uuid, p_event text, p_data jsonb DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM chat._insert_message(
    gen_random_uuid(), p_conv, NULL, 'system', NULL, NULL, NULL, false, NULL, false,
    jsonb_build_object('event', p_event, 'actor_id', p_actor) || COALESCE(p_data, '{}'::jsonb),
    NULL, NULL);
END $$;

CREATE OR REPLACE FUNCTION chat.send_message(
  p_id           uuid,
  p_conversation uuid,
  p_kind         text    DEFAULT 'text',
  p_body         text    DEFAULT NULL,
  p_reply_to     uuid    DEFAULT NULL,
  p_mentions     uuid[]  DEFAULT NULL,
  p_mention_all  boolean DEFAULT false,
  p_attachments  jsonb   DEFAULT NULL,
  p_forwarded    boolean DEFAULT false,
  p_meta         jsonb   DEFAULT NULL,
  p_client_ts    timestamptz DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.conversations;
  msg chat.messages;
  v_body text := NULLIF(btrim(COALESCE(p_body, ''), E' \n\r\t'), '');
  v_recent int;
  a jsonb;
BEGIN
  PERFORM chat._require_writable();
  IF p_id IS NULL THEN RAISE EXCEPTION 'chat: message id is required' USING ERRCODE = '22023'; END IF;

  -- A retry of a message that already went through: return it, change nothing.
  SELECT * INTO msg FROM chat.messages WHERE id = p_id;
  IF FOUND THEN
    IF msg.sender_id IS DISTINCT FROM v_me OR msg.conversation_id <> p_conversation THEN
      RAISE EXCEPTION 'chat: message id already used' USING ERRCODE = '23505';
    END IF;
    RETURN chat._msg_json(msg);
  END IF;

  SELECT * INTO c FROM chat.conversations WHERE id = p_conversation;
  IF NOT FOUND OR NOT chat._is_active_member(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  IF c.only_admins_post AND NOT chat._can_manage(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: only admins can send messages in this group' USING ERRCODE = '42501';
  END IF;
  IF p_kind NOT IN ('text','image','video','file','audio') THEN
    RAISE EXCEPTION 'chat: unknown message type %', p_kind USING ERRCODE = '22023';
  END IF;
  IF p_kind = 'text' AND v_body IS NULL THEN
    RAISE EXCEPTION 'chat: empty message' USING ERRCODE = '22023';
  END IF;
  IF v_body IS NOT NULL AND length(v_body) > (chat._setting('max_body_chars', '8000') #>> '{}')::int THEN
    RAISE EXCEPTION 'chat: message is too long' USING ERRCODE = '22001';
  END IF;
  IF p_kind <> 'text' THEN
    IF p_attachments IS NULL OR jsonb_typeof(p_attachments) <> 'array' OR jsonb_array_length(p_attachments) = 0 THEN
      RAISE EXCEPTION 'chat: attachment is missing' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_attachments IS NOT NULL AND jsonb_typeof(p_attachments) = 'array' THEN
    IF jsonb_array_length(p_attachments) > 30 THEN
      RAISE EXCEPTION 'chat: too many attachments' USING ERRCODE = '22023';
    END IF;
    -- A file must live in this message's own folder (<chat>/<message>/<name>), so a
    -- message can never point at another chat's or another message's files.
    FOR a IN SELECT * FROM jsonb_array_elements(p_attachments) LOOP
      IF COALESCE(a->>'path', '') !~ ('^' || p_conversation::text || '/' || p_id::text || '/[^/]+$')
         OR (a->>'path') LIKE '%..%' THEN
        RAISE EXCEPTION 'chat: bad attachment path' USING ERRCODE = '22023';
      END IF;
      -- The tiny blurred preview travels inside the message; keep it tiny.
      IF length(COALESCE(a->>'thumb', '')) > 6000 THEN
        RAISE EXCEPTION 'chat: attachment preview is too large' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  END IF;
  IF p_reply_to IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM chat.messages r WHERE r.id = p_reply_to AND r.conversation_id = p_conversation) THEN
    RAISE EXCEPTION 'chat: the replied message is not in this chat' USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_recent FROM chat.messages m
   WHERE m.sender_id = v_me AND m.created_at > now() - interval '10 seconds';
  IF v_recent >= (chat._setting('rate_limit_per_10s', '30') #>> '{}')::int THEN
    RAISE EXCEPTION 'chat: you are sending too fast, wait a few seconds' USING ERRCODE = 'P0001';
  END IF;

  msg := chat._insert_message(p_id, p_conversation, v_me, p_kind, v_body, p_reply_to, p_mentions,
                              p_mention_all AND c.type = 'group', p_attachments, p_forwarded,
                              p_meta - 'event' - 'actor_id' - 'ack' - 'ack_reminder' - 'task' - 'link' - 'action' - 'scheduled',
                              NULL, p_client_ts);
  RETURN chat._msg_json(msg);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Ticks
-- ─────────────────────────────────────────────────────────────────────────────
-- "My device has everything up to now" for all my chats. Called on connect,
-- on every incoming message and on coming back to the screen.
CREATE OR REPLACE FUNCTION chat.mark_delivered()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); r record;
BEGIN
  FOR r IN
    SELECT m.conversation_id, m.last_delivered_seq AS old_seq, c.last_seq AS new_seq
      FROM chat.members m
      JOIN chat.conversations c ON c.id = m.conversation_id
     WHERE m.employee_id = v_me AND m.left_at IS NULL AND c.last_seq > m.last_delivered_seq
     FOR UPDATE OF m
  LOOP
    UPDATE chat.members SET last_delivered_seq = r.new_seq
     WHERE conversation_id = r.conversation_id AND employee_id = v_me;
    INSERT INTO chat.read_log (conversation_id, employee_id, kind, upto_seq)
    VALUES (r.conversation_id, v_me, 'delivered', r.new_seq);
    PERFORM chat._notify_receipt(r.conversation_id, v_me, r.old_seq, r.new_seq);
  END LOOP;
  INSERT INTO chat.profiles (employee_id, last_seen_at) VALUES (v_me, now())
  ON CONFLICT (employee_id) DO UPDATE SET last_seen_at = now();
END $$;

CREATE OR REPLACE FUNCTION chat.mark_read(p_conversation uuid, p_upto_seq bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  mem chat.members;
  v_last bigint;
  v_new bigint;
BEGIN
  SELECT m.* INTO mem FROM chat.members m
   WHERE m.conversation_id = p_conversation AND m.employee_id = v_me AND m.left_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;       -- moderators viewing a group leave no ticks
  SELECT c.last_seq INTO v_last FROM chat.conversations c WHERE c.id = p_conversation;
  v_new := LEAST(COALESCE(p_upto_seq, v_last), v_last);
  IF v_new > mem.last_read_seq THEN
    UPDATE chat.members
       SET last_read_seq = v_new, last_delivered_seq = GREATEST(last_delivered_seq, v_new)
     WHERE conversation_id = p_conversation AND employee_id = v_me;
    INSERT INTO chat.read_log (conversation_id, employee_id, kind, upto_seq)
    VALUES (p_conversation, v_me, 'read', v_new);
    IF mem.last_delivered_seq < v_new THEN
      INSERT INTO chat.read_log (conversation_id, employee_id, kind, upto_seq)
      VALUES (p_conversation, v_me, 'delivered', v_new);
    END IF;
    PERFORM chat._notify_receipt(p_conversation, v_me, mem.last_read_seq, v_new);
    -- my other devices: clear the unread badge there too
    PERFORM chat._send_to(v_me, 'read_self', jsonb_build_object(
      'conversation_id', p_conversation, 'last_read_seq', v_new));
  END IF;
  RETURN jsonb_build_object('last_read_seq', GREATEST(v_new, mem.last_read_seq));
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Edit, delete, react, star
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.edit_message(p_message uuid, p_body text, p_mentions uuid[] DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  msg chat.messages;
  v_body text := NULLIF(btrim(COALESCE(p_body, ''), E' \n\r\t'), '');
  v_own boolean;
  v_mod boolean;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO msg FROM chat.messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002'; END IF;
  IF msg.deleted_at IS NOT NULL OR msg.kind IN ('system','call','poll') THEN
    RAISE EXCEPTION 'chat: this message cannot be edited' USING ERRCODE = '42501';
  END IF;
  IF v_body IS NULL AND msg.kind = 'text' THEN
    RAISE EXCEPTION 'chat: empty message' USING ERRCODE = '22023';
  END IF;
  IF v_body IS NOT NULL AND length(v_body) > (chat._setting('max_body_chars', '8000') #>> '{}')::int THEN
    RAISE EXCEPTION 'chat: message is too long' USING ERRCODE = '22001';
  END IF;

  v_own := msg.sender_id = v_me AND chat._is_active_member(msg.conversation_id, v_me);
  v_mod := chat._is_moderator(msg.conversation_id, v_me);
  IF v_own AND msg.created_at > now() - make_interval(mins => (chat._setting('edit_window_minutes', '15') #>> '{}')::int) THEN
    NULL;                                  -- own message inside the window
  ELSIF v_mod THEN
    NULL;                                  -- superadmin, any time
  ELSIF v_own THEN
    RAISE EXCEPTION 'chat: the time to edit this message has passed' USING ERRCODE = '42501';
  ELSE
    RAISE EXCEPTION 'chat: you cannot edit this message' USING ERRCODE = '42501';
  END IF;

  INSERT INTO chat.message_audit (message_id, conversation_id, action, old_body, old_meta, actor_id)
  VALUES (msg.id, msg.conversation_id,
          CASE WHEN msg.sender_id IS DISTINCT FROM v_me THEN 'admin_edit' ELSE 'edit' END,
          msg.body, msg.meta, v_me);

  -- The link preview belongs to the old text: drop it, a new one is fetched below.
  UPDATE chat.messages SET body = v_body, edited_at = now(), edited_by = v_me, meta = meta - 'link'
   WHERE id = p_message RETURNING * INTO msg;
  PERFORM chat._link_kick(msg);

  IF p_mentions IS NOT NULL THEN
    DELETE FROM chat.mentions WHERE message_id = p_message;
    INSERT INTO chat.mentions (message_id, employee_id, conversation_id, seq)
    SELECT p_message, m.employee_id, msg.conversation_id, msg.seq
      FROM chat.members m
     WHERE m.conversation_id = msg.conversation_id AND m.left_at IS NULL AND m.employee_id = ANY (p_mentions)
    ON CONFLICT DO NOTHING;
  END IF;

  PERFORM chat._fanout(msg.conversation_id, 'message_updated', jsonb_build_object('message', chat._msg_json(msg)));
  RETURN chat._msg_json(msg);
END $$;

-- p_for_everyone = true : the message shows as "deleted" for all (kept in audit).
-- p_for_everyone = false: hidden only for the caller.
CREATE OR REPLACE FUNCTION chat.delete_message(p_message uuid, p_for_everyone boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  msg chat.messages;
  v_own boolean;
BEGIN
  SELECT * INTO msg FROM chat.messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT chat._can_read(msg.conversation_id, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;

  IF NOT COALESCE(p_for_everyone, false) THEN
    INSERT INTO chat.hidden_messages (message_id, employee_id) VALUES (p_message, v_me)
    ON CONFLICT DO NOTHING;
    PERFORM chat._send_to(v_me, 'message_hidden', jsonb_build_object(
      'conversation_id', msg.conversation_id, 'message_id', p_message));
    RETURN jsonb_build_object('hidden', true);
  END IF;

  PERFORM chat._require_writable();
  IF msg.deleted_at IS NOT NULL THEN RETURN chat._msg_json(msg); END IF;
  IF msg.kind IN ('system', 'call') THEN
    RAISE EXCEPTION 'chat: this message cannot be deleted' USING ERRCODE = '42501';
  END IF;

  v_own := msg.sender_id = v_me AND chat._is_active_member(msg.conversation_id, v_me);
  IF v_own AND msg.created_at > now() - make_interval(hours => (chat._setting('delete_window_hours', '48') #>> '{}')::int) THEN
    NULL;                                  -- own message inside the window
  ELSIF chat._can_manage(msg.conversation_id, v_me) AND
        EXISTS (SELECT 1 FROM chat.conversations c WHERE c.id = msg.conversation_id AND c.type = 'group') THEN
    NULL;                                  -- group admin or superadmin, in a group
  ELSIF chat._is_moderator(msg.conversation_id, v_me) THEN
    NULL;                                  -- superadmin who opened this private chat
  ELSIF v_own THEN
    RAISE EXCEPTION 'chat: the time to delete this message for everyone has passed' USING ERRCODE = '42501';
  ELSE
    RAISE EXCEPTION 'chat: you cannot delete this message' USING ERRCODE = '42501';
  END IF;

  INSERT INTO chat.message_audit (message_id, conversation_id, action, old_body, old_meta, actor_id)
  VALUES (msg.id, msg.conversation_id,
          CASE WHEN msg.sender_id IS DISTINCT FROM v_me THEN 'admin_delete' ELSE 'delete' END,
          msg.body, msg.meta, v_me);

  -- The row and its files stay (records, audit); they are only flagged.
  UPDATE chat.messages SET deleted_at = now(), deleted_by = v_me, training_excluded = true
   WHERE id = p_message RETURNING * INTO msg;

  PERFORM chat._fanout(msg.conversation_id, 'message_updated', jsonb_build_object('message', chat._msg_json(msg)));
  RETURN chat._msg_json(msg);
END $$;

-- p_emoji NULL removes my reaction.
CREATE OR REPLACE FUNCTION chat.react(p_message uuid, p_emoji text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); msg chat.messages; v_reactions jsonb;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO msg FROM chat.messages WHERE id = p_message;
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT chat._is_active_member(msg.conversation_id, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  IF msg.deleted_at IS NOT NULL OR msg.kind = 'system' THEN
    RAISE EXCEPTION 'chat: cannot react to this message' USING ERRCODE = '42501';
  END IF;
  IF p_emoji IS NULL OR btrim(p_emoji) = '' THEN
    DELETE FROM chat.reactions WHERE message_id = p_message AND employee_id = v_me;
  ELSE
    IF length(p_emoji) > 16 THEN RAISE EXCEPTION 'chat: bad emoji' USING ERRCODE = '22023'; END IF;
    INSERT INTO chat.reactions (message_id, employee_id, emoji) VALUES (p_message, v_me, p_emoji)
    ON CONFLICT (message_id, employee_id) DO UPDATE SET emoji = EXCLUDED.emoji, created_at = now();
  END IF;
  v_reactions := COALESCE((SELECT jsonb_agg(jsonb_build_object('e', r.emoji, 'by', r.employee_id) ORDER BY r.created_at)
                             FROM chat.reactions r WHERE r.message_id = p_message), '[]'::jsonb);
  PERFORM chat._fanout(msg.conversation_id, 'reaction', jsonb_build_object(
    'conversation_id', msg.conversation_id, 'message_id', p_message, 'reactions', v_reactions));
  RETURN v_reactions;
END $$;

CREATE OR REPLACE FUNCTION chat.star(p_message uuid, p_on boolean DEFAULT true)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v_conv uuid;
BEGIN
  SELECT conversation_id INTO v_conv FROM chat.messages WHERE id = p_message;
  IF v_conv IS NULL OR NOT chat._can_read(v_conv, v_me) THEN
    RAISE EXCEPTION 'chat: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF COALESCE(p_on, true) THEN
    INSERT INTO chat.starred (message_id, employee_id) VALUES (p_message, v_me) ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM chat.starred WHERE message_id = p_message AND employee_id = v_me;
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Private chats and groups
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.start_dm(p_other uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v_key text; v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.employees e
                  WHERE e.id = p_other AND e.is_active AND e.auth_user_id IS NOT NULL) THEN
    RAISE EXCEPTION 'chat: this person is not available' USING ERRCODE = 'P0002';
  END IF;
  v_key := LEAST(v_me::text, p_other::text) || ':' || GREATEST(v_me::text, p_other::text);
  SELECT id INTO v_id FROM chat.conversations WHERE dm_key = v_key;
  IF v_id IS NULL THEN
    PERFORM chat._require_writable();
    INSERT INTO chat.conversations (type, dm_key, created_by) VALUES ('dm', v_key, v_me)
    ON CONFLICT (dm_key) DO NOTHING RETURNING id INTO v_id;
    IF v_id IS NULL THEN SELECT id INTO v_id FROM chat.conversations WHERE dm_key = v_key; END IF;
    INSERT INTO chat.members (conversation_id, employee_id, added_by)
    VALUES (v_id, v_me, v_me), (v_id, p_other, v_me)
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION chat.create_group(
  p_title text, p_member_ids uuid[], p_description text DEFAULT NULL, p_only_admins_post boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v_id uuid; v_title text := NULLIF(btrim(COALESCE(p_title, '')), '');
BEGIN
  PERFORM chat._require_writable();
  IF chat._role_of(v_me) NOT IN ('superadmin','admin') THEN
    RAISE EXCEPTION 'chat: only admins can create groups' USING ERRCODE = '42501';
  END IF;
  IF v_title IS NULL OR length(v_title) > 100 THEN
    RAISE EXCEPTION 'chat: group name must be 1 to 100 characters' USING ERRCODE = '22023';
  END IF;
  INSERT INTO chat.conversations (type, title, description, only_admins_post, created_by)
  VALUES ('group', v_title, NULLIF(btrim(COALESCE(p_description, '')), ''), COALESCE(p_only_admins_post, false), v_me)
  RETURNING id INTO v_id;
  INSERT INTO chat.members (conversation_id, employee_id, role, added_by) VALUES (v_id, v_me, 'admin', v_me);
  INSERT INTO chat.members (conversation_id, employee_id, role, added_by)
  SELECT v_id, e.id, chat._group_role_for(e.id), v_me FROM public.employees e
   WHERE e.id = ANY (COALESCE(p_member_ids, '{}'::uuid[])) AND e.id <> v_me
     AND e.is_active AND e.auth_user_id IS NOT NULL
  ON CONFLICT DO NOTHING;
  PERFORM chat._system_message(v_id, v_me, 'group_created', jsonb_build_object('title', v_title));
  RETURN v_id;
END $$;

-- p_show_history: the admin is asked every time. false = the new person
-- sees only messages sent after they were added.
CREATE OR REPLACE FUNCTION chat.add_members(p_conversation uuid, p_member_ids uuid[], p_show_history boolean DEFAULT true)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  c chat.conversations;
  v_added uuid[];
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO c FROM chat.conversations WHERE id = p_conversation FOR UPDATE;
  IF NOT FOUND OR c.type <> 'group' THEN RAISE EXCEPTION 'chat: group not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT chat._can_manage(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: only group admins can add people' USING ERRCODE = '42501';
  END IF;

  WITH ins AS (
    INSERT INTO chat.members AS mm (conversation_id, employee_id, role, added_by, history_from_seq, last_read_seq, last_delivered_seq)
    SELECT p_conversation, e.id, chat._group_role_for(e.id), v_me,
           CASE WHEN COALESCE(p_show_history, true) THEN 0 ELSE c.last_seq END, c.last_seq, c.last_seq
      FROM public.employees e
     WHERE e.id = ANY (COALESCE(p_member_ids, '{}'::uuid[])) AND e.is_active AND e.auth_user_id IS NOT NULL
    ON CONFLICT (conversation_id, employee_id) DO UPDATE
       SET left_at = NULL, left_seq = NULL, added_by = v_me, joined_at = now(), role = EXCLUDED.role,
           history_from_seq = CASE WHEN COALESCE(p_show_history, true)
                                   THEN mm.history_from_seq ELSE c.last_seq END,
           last_read_seq = c.last_seq, last_delivered_seq = c.last_seq
     WHERE mm.left_at IS NOT NULL
    RETURNING mm.employee_id)
  SELECT array_agg(employee_id) INTO v_added FROM ins;

  IF v_added IS NULL THEN RETURN 0; END IF;
  PERFORM chat._system_message(p_conversation, v_me, 'members_added', jsonb_build_object('target_ids', to_jsonb(v_added)));
  PERFORM chat._fanout(p_conversation, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'members'));
  RETURN array_length(v_added, 1);
END $$;

CREATE OR REPLACE FUNCTION chat._leave(p_conv uuid, p_emp uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_seq bigint;
BEGIN
  SELECT last_seq INTO v_seq FROM chat.conversations WHERE id = p_conv;
  UPDATE chat.members SET left_at = now(), left_seq = v_seq, role = 'member'
   WHERE conversation_id = p_conv AND employee_id = p_emp AND left_at IS NULL;
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION chat.remove_member(p_conversation uuid, p_employee uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); c chat.conversations;
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO c FROM chat.conversations WHERE id = p_conversation FOR UPDATE;
  IF NOT FOUND OR c.type <> 'group' THEN RAISE EXCEPTION 'chat: group not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT chat._can_manage(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: only group admins can remove people' USING ERRCODE = '42501';
  END IF;
  -- Tell everyone (including the person leaving) before they stop receiving.
  IF chat._is_active_member(p_conversation, p_employee) THEN
    PERFORM chat._system_message(p_conversation, v_me, 'member_removed', jsonb_build_object('target_ids', jsonb_build_array(p_employee)));
    PERFORM chat._send_to(p_employee, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'removed'));
    PERFORM chat._leave(p_conversation, p_employee);
    PERFORM chat._fanout(p_conversation, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'members'));
  END IF;
END $$;

-- Company, team and project groups cannot be left; an admin has to remove you.
CREATE OR REPLACE FUNCTION chat.leave_group(p_conversation uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); c chat.conversations; v_next uuid;
BEGIN
  SELECT * INTO c FROM chat.conversations WHERE id = p_conversation FOR UPDATE;
  IF NOT FOUND OR c.type <> 'group' THEN RAISE EXCEPTION 'chat: group not found' USING ERRCODE = 'P0002'; END IF;
  IF c.origin <> 'manual' THEN
    RAISE EXCEPTION 'chat: you cannot leave this group. You can mute it instead.' USING ERRCODE = '42501';
  END IF;
  IF NOT chat._is_active_member(p_conversation, v_me) THEN RETURN; END IF;
  PERFORM chat._system_message(p_conversation, v_me, 'member_left', '{}'::jsonb);
  PERFORM chat._leave(p_conversation, v_me);
  -- Never leave a group without an admin: promote the longest-standing member.
  IF NOT EXISTS (SELECT 1 FROM chat.members WHERE conversation_id = p_conversation AND left_at IS NULL AND role = 'admin') THEN
    SELECT employee_id INTO v_next FROM chat.members
     WHERE conversation_id = p_conversation AND left_at IS NULL ORDER BY joined_at LIMIT 1;
    IF v_next IS NOT NULL THEN
      UPDATE chat.members SET role = 'admin' WHERE conversation_id = p_conversation AND employee_id = v_next;
    END IF;
  END IF;
  PERFORM chat._fanout(p_conversation, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'members'));
  PERFORM chat._send_to(v_me, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'left'));
END $$;

CREATE OR REPLACE FUNCTION chat.set_member_role(p_conversation uuid, p_employee uuid, p_role text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  PERFORM chat._require_writable();
  IF p_role NOT IN ('admin','member') THEN RAISE EXCEPTION 'chat: bad role' USING ERRCODE = '22023'; END IF;
  IF NOT chat._can_manage(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: only group admins can change roles' USING ERRCODE = '42501';
  END IF;
  UPDATE chat.members SET role = p_role
   WHERE conversation_id = p_conversation AND employee_id = p_employee AND left_at IS NULL;
  IF p_role = 'member' AND NOT EXISTS (
       SELECT 1 FROM chat.members WHERE conversation_id = p_conversation AND left_at IS NULL AND role = 'admin') THEN
    RAISE EXCEPTION 'chat: a group needs at least one admin' USING ERRCODE = '42501';
  END IF;
  PERFORM chat._fanout(p_conversation, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'members'));
END $$;

-- NULL parameters mean "leave as it is".
CREATE OR REPLACE FUNCTION chat.update_group(
  p_conversation uuid, p_title text DEFAULT NULL, p_description text DEFAULT NULL,
  p_only_admins_post boolean DEFAULT NULL, p_avatar_path text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); c chat.conversations; v_title text := NULLIF(btrim(COALESCE(p_title, '')), '');
BEGIN
  PERFORM chat._require_writable();
  SELECT * INTO c FROM chat.conversations WHERE id = p_conversation FOR UPDATE;
  IF NOT FOUND OR c.type <> 'group' THEN RAISE EXCEPTION 'chat: group not found' USING ERRCODE = 'P0002'; END IF;
  IF NOT chat._can_manage(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: only group admins can change the group' USING ERRCODE = '42501';
  END IF;
  IF v_title IS NOT NULL AND length(v_title) > 100 THEN
    RAISE EXCEPTION 'chat: group name must be 1 to 100 characters' USING ERRCODE = '22023';
  END IF;
  IF p_avatar_path IS NOT NULL AND p_avatar_path <> '' AND p_avatar_path NOT LIKE p_conversation::text || '/%' THEN
    RAISE EXCEPTION 'chat: bad photo path' USING ERRCODE = '22023';
  END IF;
  UPDATE chat.conversations
     SET title = COALESCE(v_title, title),
         description = CASE WHEN p_description IS NULL THEN description ELSE NULLIF(btrim(p_description), '') END,
         only_admins_post = COALESCE(p_only_admins_post, only_admins_post),
         avatar_path = CASE WHEN p_avatar_path IS NULL THEN avatar_path ELSE NULLIF(p_avatar_path, '') END,
         updated_at = now()
   WHERE id = p_conversation;
  IF v_title IS NOT NULL AND v_title <> c.title THEN
    PERFORM chat._system_message(p_conversation, v_me, 'title_changed', jsonb_build_object('title', v_title));
  END IF;
  PERFORM chat._fanout(p_conversation, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'details'));
END $$;

-- Mute, pin, archive, clear: only affect the caller's own view.
CREATE OR REPLACE FUNCTION chat.set_chat_prefs(
  p_conversation uuid, p_muted_until timestamptz DEFAULT NULL, p_unmute boolean DEFAULT false,
  p_pinned boolean DEFAULT NULL, p_archived boolean DEFAULT NULL, p_clear boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v_seq bigint;
BEGIN
  SELECT last_seq INTO v_seq FROM chat.conversations WHERE id = p_conversation;
  UPDATE chat.members
     SET muted_until = CASE WHEN COALESCE(p_unmute, false) THEN NULL ELSE COALESCE(p_muted_until, muted_until) END,
         pinned_at = CASE WHEN p_pinned IS NULL THEN pinned_at WHEN p_pinned THEN COALESCE(pinned_at, now()) ELSE NULL END,
         archived = COALESCE(p_archived, archived),
         cleared_before_seq = CASE WHEN COALESCE(p_clear, false) THEN COALESCE(left_seq, v_seq) ELSE cleared_before_seq END,
         last_read_seq = CASE WHEN COALESCE(p_clear, false) THEN GREATEST(last_read_seq, COALESCE(left_seq, v_seq)) ELSE last_read_seq END
   WHERE conversation_id = p_conversation AND employee_id = v_me;
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501'; END IF;
  PERFORM chat._send_to(v_me, 'conversation', jsonb_build_object('conversation_id', p_conversation, 'reason', 'prefs'));
  RETURN chat._conv_json(p_conversation, v_me);
END $$;

CREATE OR REPLACE FUNCTION chat.update_profile(p_about text DEFAULT NULL, p_avatar_path text DEFAULT NULL, p_prefs jsonb DEFAULT NULL, p_accept_notice boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); p chat.profiles;
BEGIN
  IF p_avatar_path IS NOT NULL AND p_avatar_path <> '' AND p_avatar_path NOT LIKE 'profiles/' || v_me::text || '/%' THEN
    RAISE EXCEPTION 'chat: bad photo path' USING ERRCODE = '22023';
  END IF;
  INSERT INTO chat.profiles (employee_id) VALUES (v_me) ON CONFLICT DO NOTHING;
  UPDATE chat.profiles
     SET about = CASE WHEN p_about IS NULL THEN about ELSE NULLIF(left(btrim(p_about), 140), '') END,
         avatar_path = CASE WHEN p_avatar_path IS NULL THEN avatar_path ELSE NULLIF(p_avatar_path, '') END,
         prefs = CASE WHEN p_prefs IS NULL THEN prefs ELSE prefs || p_prefs END,
         notice_accepted_at = CASE WHEN COALESCE(p_accept_notice, false) THEN COALESCE(notice_accepted_at, now()) ELSE notice_accepted_at END,
         updated_at = now()
   WHERE employee_id = v_me
   RETURNING * INTO p;
  RETURN to_jsonb(p);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Superadmin
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._require_superadmin()
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  IF chat._role_of(v_me) <> 'superadmin' THEN
    RAISE EXCEPTION 'chat: superadmin only' USING ERRCODE = '42501';
  END IF;
  RETURN v_me;
END $$;

-- p_role NULL = back to an ordinary member. The groups follow at once: a new superadmin or
-- chat admin joins the automatic groups as group admin, a former one stops being it there.
CREATE OR REPLACE FUNCTION chat.set_user_role(p_employee uuid, p_role text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._require_superadmin();
BEGIN
  IF p_role IS NULL THEN
    DELETE FROM chat.user_roles WHERE employee_id = p_employee;
  ELSIF p_role IN ('superadmin','admin','member') THEN
    INSERT INTO chat.user_roles (employee_id, role, set_by) VALUES (p_employee, p_role, v_me)
    ON CONFLICT (employee_id) DO UPDATE SET role = EXCLUDED.role, set_by = v_me, set_at = now();
  ELSE
    RAISE EXCEPTION 'chat: bad role' USING ERRCODE = '22023';
  END IF;
  -- A superadmin cannot remove the last superadmin (including themselves).
  IF NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.is_active AND chat._role_of(e.id) = 'superadmin') THEN
    RAISE EXCEPTION 'chat: there must be at least one superadmin' USING ERRCODE = '42501';
  END IF;
  IF chat._group_role_for(p_employee) = 'member' THEN
    UPDATE chat.members m SET role = 'member' FROM chat.conversations c
     WHERE c.id = m.conversation_id AND c.origin IN ('auto_company', 'auto_team', 'auto_project')
       AND m.employee_id = p_employee AND m.role = 'admin';
  END IF;
  PERFORM chat._sync_auto_groups();        -- chat_04_auto_groups.sql
  RETURN chat._role_of(p_employee);
END $$;

CREATE OR REPLACE FUNCTION chat.set_setting(p_key text, p_value jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._require_superadmin();
BEGIN
  IF p_key = 'mode' AND (p_value #>> '{}') NOT IN ('on','read_only','off') THEN
    RAISE EXCEPTION 'chat: mode must be on, read_only or off' USING ERRCODE = '22023';
  END IF;
  IF p_key = 'access' AND (jsonb_typeof(p_value) <> 'string' OR (p_value #>> '{}') NOT IN ('everyone','pilot')) THEN
    RAISE EXCEPTION 'chat: access must be everyone or pilot' USING ERRCODE = '22023';
  END IF;
  IF p_key = 'pilot_employees' AND (
       jsonb_typeof(p_value) <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_value) x
                   WHERE jsonb_typeof(x.value) <> 'string'
                      OR NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id::text = x.value #>> '{}'))) THEN
    RAISE EXCEPTION 'chat: the list of people is not valid' USING ERRCODE = '22023';
  END IF;
  INSERT INTO chat.settings (key, value, updated_by) VALUES (p_key, p_value, v_me)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = v_me, updated_at = now();
  -- The person changing the lock must still be inside it afterwards.
  IF p_key IN ('access', 'pilot_employees') AND NOT chat._allowed(v_me) THEN
    RAISE EXCEPTION 'chat: keep yourself on the list, or you would lock yourself out' USING ERRCODE = '22023';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION chat.admin_overview()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._require_superadmin();
  -- the test logins and their chats (kept out of auto groups too): a real superadmin does not see them here
  v_test jsonb := chat._setting('auto_groups_exclude', '[]'::jsonb);
  v_all boolean;
BEGIN
  v_all := v_test ? v_me::text;
  RETURN jsonb_build_object(
    'settings', (SELECT jsonb_object_agg(s.key, s.value) FROM chat.settings s),
    'groups', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id, 'title', c.title, 'origin', c.origin, 'created_at', c.created_at,
               'last_message_at', c.last_message_at, 'messages', c.last_seq,
               'members', (SELECT count(*) FROM chat.members m WHERE m.conversation_id = c.id AND m.left_at IS NULL))
             ORDER BY c.last_message_at DESC NULLS LAST)
        FROM chat.conversations c
       WHERE c.type = 'group' AND c.origin <> 'bot'
         AND (v_all OR c.origin <> 'manual'
              OR NOT EXISTS (SELECT 1 FROM chat.members m WHERE m.conversation_id = c.id AND m.left_at IS NULL)
              OR EXISTS (SELECT 1 FROM chat.members m
                          WHERE m.conversation_id = c.id AND m.left_at IS NULL AND NOT (v_test ? m.employee_id::text)))), '[]'::jsonb),
    'private_chats', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id, 'last_message_at', c.last_message_at, 'messages', c.last_seq,
               'people', (SELECT jsonb_agg(m.employee_id) FROM chat.members m WHERE m.conversation_id = c.id))
             ORDER BY c.last_message_at DESC NULLS LAST)
        FROM chat.conversations c
       WHERE c.type = 'dm' AND c.last_seq > 0
         AND (v_all OR EXISTS (SELECT 1 FROM chat.members m
                                WHERE m.conversation_id = c.id AND NOT (v_test ? m.employee_id::text)))), '[]'::jsonb),
    'audit_log', COALESCE((
      SELECT jsonb_agg(to_jsonb(q)) FROM (
        SELECT g.id, g.superadmin_id, g.conversation_id, g.reason, g.granted_at, g.expires_at
          FROM chat.audit_grants g ORDER BY g.granted_at DESC LIMIT 200) q), '[]'::jsonb),
    'totals', jsonb_build_object(
      'messages', (SELECT count(*) FROM chat.messages),
      'messages_today', (SELECT count(*) FROM chat.messages WHERE created_at > date_trunc('day', now())),
      'active_today', (SELECT count(*) FROM chat.profiles WHERE last_seen_at > date_trunc('day', now()))));
END $$;

-- Opens a private chat for a superadmin: one tap, no reason asked, no time limit
-- (owner's decision, 28 Dec 2026; before that it needed a reason and lasted 30 minutes).
-- Who opened which chat and when is still kept forever and shown in the audit log.
-- A person who stops being superadmin loses the access at once (_is_moderator checks the role).
DELETE FROM chat.settings WHERE key = 'audit_grant_minutes';
CREATE OR REPLACE FUNCTION chat.audit_open(p_conversation uuid, p_reason text DEFAULT NULL)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._require_superadmin();
  v_until timestamptz := 'infinity';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM chat.conversations WHERE id = p_conversation) THEN
    RAISE EXCEPTION 'chat: chat not found' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO chat.audit_grants (superadmin_id, conversation_id, reason, expires_at)
  VALUES (v_me, p_conversation, btrim(COALESCE(p_reason, '')), v_until);
  RETURN v_until;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Grants: only the API functions are callable from the browser.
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
