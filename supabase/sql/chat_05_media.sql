-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 05: photos, videos, documents and voice notes (access rules)
-- ═════════════════════════════════════════════════════════════════════════════
-- Apply after chat_02_functions.sql, as role postgres. Safe to re-run.
-- The bucket and its storage policies are in chat_06_media_storage.sql
-- (they need the supabase_admin role).
--
-- Files live in the private bucket "chat-media" under
--     <conversation id>/<message id>/<file name>
-- A file is uploaded first, then the message that lists it is sent
-- (chat.send_message already refuses a path outside the chat's own folder).
-- Nothing is ever deleted from the bucket: a message "deleted for everyone"
-- only stops its files from being opened.

INSERT INTO chat.settings (key, value) VALUES
  -- Biggest single file, in MB. Keep it equal to the chat-media bucket limit
  -- (chat_06_media_storage.sql). The storage service itself stops at 200 MB
  -- (FILE_SIZE_LIMIT in /opt/supabase/docker-compose.hagerstone.yml, which
  -- overrides the 50 MB line in docker-compose.yml).
  ('max_file_mb', '100'),
  -- File endings that are never accepted (programs and scripts).
  ('blocked_file_types', '["exe","msi","bat","cmd","com","scr","pif","apk","jar","js","vbs","ps1","sh","dll","lnk","hta","cpl","reg","app","dmg"]')
ON CONFLICT (key) DO NOTHING;

-- May the signed-in person open this file?
--   * they can read the chat it belongs to, and
--   * the message is not deleted, and
--   * it is inside the part of the history they are allowed to see
--     (same window as chat.get_messages: after "show earlier messages = no",
--     and up to the moment they left).
-- While the message does not exist yet (the file is still being uploaded),
-- only current members of the chat can see it.
CREATE OR REPLACE FUNCTION chat.media_can_read(p_path text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat.me();
  v_conv uuid;
  v_msg uuid;
  m record;
  mem chat.members;
BEGIN
  -- A person's profile photo (profiles/<employee id>/<file>): anyone who can use chat may see it.
  IF v_me IS NOT NULL AND p_path ~ '^profiles/[0-9a-f-]{36}/[^/]+$' THEN
    RETURN true;
  END IF;
  IF v_me IS NULL OR p_path IS NULL OR p_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[^/]+$' THEN
    RETURN false;
  END IF;
  v_conv := split_part(p_path, '/', 1)::uuid;
  v_msg  := split_part(p_path, '/', 2)::uuid;

  IF chat._can_read(v_conv, v_me) THEN
    SELECT x.conversation_id, x.seq, x.deleted_at INTO m FROM chat.messages x WHERE x.id = v_msg;
    IF NOT FOUND THEN
      RETURN chat._is_active_member(v_conv, v_me);    -- being uploaded, not sent yet
    END IF;
    IF m.conversation_id = v_conv AND m.deleted_at IS NULL THEN
      SELECT * INTO mem FROM chat.members WHERE conversation_id = v_conv AND employee_id = v_me;
      IF NOT FOUND THEN
        IF chat._is_moderator(v_conv, v_me) THEN RETURN true; END IF;
      ELSIF m.seq > mem.history_from_seq AND (mem.left_seq IS NULL OR m.seq <= mem.left_seq) THEN
        RETURN true;
      END IF;
    END IF;
  END IF;

  -- A forwarded message points at the original file. It is readable by anyone
  -- who can see a (not deleted) message that carries it.
  RETURN EXISTS (
    SELECT 1 FROM chat.attachments a
      JOIN chat.messages fm ON fm.id = a.message_id
     WHERE a.storage_path = p_path AND a.message_id <> v_msg
       AND fm.deleted_at IS NULL AND chat._can_see(fm.id, v_me));
EXCEPTION WHEN others THEN
  RETURN false;
END $$;

-- May the signed-in person upload this file?
--   * chat is switched on, they are a current member and allowed to post,
--   * the path is <this chat>/<a message id>/<one file name>,
--   * that message has not been sent yet (nobody can add files to an existing message),
--   * the file type is not on the blocked list.
CREATE OR REPLACE FUNCTION chat.media_can_write(p_path text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat.me();
  v_conv uuid;
  v_msg uuid;
  v_name text;
  v_ext text;
  c chat.conversations;
BEGIN
  -- Own profile photo: only into one's own folder, only a picture, only while chat is on.
  IF v_me IS NOT NULL AND p_path ~ ('^profiles/' || v_me::text || '/[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp)$') THEN
    RETURN chat._setting('mode', '"on"') #>> '{}' = 'on';
  END IF;
  IF v_me IS NULL OR p_path IS NULL OR p_path !~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/[^/]+$' OR p_path LIKE '%..%' THEN
    RETURN false;
  END IF;
  IF chat._setting('mode', '"on"') #>> '{}' <> 'on' THEN RETURN false; END IF;
  v_conv := split_part(p_path, '/', 1)::uuid;
  v_msg  := split_part(p_path, '/', 2)::uuid;
  v_name := split_part(p_path, '/', 3);

  SELECT * INTO c FROM chat.conversations WHERE id = v_conv;
  IF NOT FOUND OR NOT chat._is_active_member(v_conv, v_me) THEN RETURN false; END IF;
  IF c.only_admins_post AND NOT chat._can_manage(v_conv, v_me) THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM chat.messages x WHERE x.id = v_msg) THEN RETURN false; END IF;

  v_ext := lower(substring(v_name FROM '\.([^.]+)$'));
  IF v_ext IS NOT NULL
     AND chat._setting('blocked_file_types', '[]') @> to_jsonb(v_ext) THEN
    RETURN false;
  END IF;
  RETURN true;
EXCEPTION WHEN others THEN
  RETURN false;
END $$;

REVOKE ALL ON FUNCTION chat.media_can_read(text)  FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION chat.media_can_write(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.media_can_read(text)  TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION chat.media_can_write(text) TO authenticated, service_role;

-- The photos and videos, the documents, or the links of one chat, newest first
-- (the "Media, links and docs" screen in the chat details). Same reading rules as get_messages:
-- only what this person may see (history start, cleared chat, left group, deleted for me).
CREATE OR REPLACE FUNCTION chat.list_media(
  p_conversation uuid,
  p_kind         text   DEFAULT 'media',
  p_before_seq   bigint DEFAULT NULL,
  p_limit        int    DEFAULT 60)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._me();
  mem chat.members;
  v_floor bigint := 0;
  v_top bigint := NULL;
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 60), 1), 200);
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('media', 'docs', 'links') THEN
    RAISE EXCEPTION 'chat: unknown list %', p_kind USING ERRCODE = '22023';
  END IF;
  IF NOT chat._can_read(p_conversation, v_me) THEN
    RAISE EXCEPTION 'chat: you are not in this chat' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO mem FROM chat.members WHERE conversation_id = p_conversation AND employee_id = v_me;
  IF FOUND THEN
    v_floor := GREATEST(mem.history_from_seq, mem.cleared_before_seq);
    v_top := mem.left_seq;
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(chat._msg_json(m) ORDER BY m.seq DESC) FROM chat.messages m
     WHERE m.id IN (
      SELECT x.id FROM chat.messages x
       WHERE x.conversation_id = p_conversation
         AND x.deleted_at IS NULL
         AND x.seq > v_floor
         AND (v_top IS NULL OR x.seq <= v_top)
         AND (p_before_seq IS NULL OR x.seq < p_before_seq)
         AND CASE p_kind
               WHEN 'media' THEN x.kind IN ('image', 'video')
               WHEN 'docs'  THEN x.kind IN ('file', 'audio')
               ELSE x.kind = 'text' AND x.body ~* 'https?://'
             END
         AND NOT EXISTS (SELECT 1 FROM chat.hidden_messages h WHERE h.message_id = x.id AND h.employee_id = v_me)
       ORDER BY x.seq DESC LIMIT v_limit)), '[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION chat.list_media(uuid, text, bigint, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.list_media(uuid, text, bigint, int) TO authenticated, service_role;
