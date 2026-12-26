-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 06: the private file bucket and who may use it
-- ═════════════════════════════════════════════════════════════════════════════
-- Apply after chat_05_media.sql. storage.objects belongs to Supabase's own
-- storage role, so run THIS file as supabase_admin (same as chat_03_realtime.sql):
--   psql "<url with supabase_admin>" -v ON_ERROR_STOP=1 -1 -f chat_06_media_storage.sql
-- Safe to re-run. Touches only the "chat-media" bucket; every other bucket and
-- its policies are left exactly as they are.

-- Private: a file can only be opened with a short-lived signed link, and a
-- signed link is only given to someone chat.media_can_read() accepts.
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('chat-media', 'chat-media', false, 104857600)
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;

DROP POLICY IF EXISTS chat_media_read ON storage.objects;
CREATE POLICY chat_media_read ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'chat-media' AND chat.media_can_read(name));

DROP POLICY IF EXISTS chat_media_upload ON storage.objects;
CREATE POLICY chat_media_upload ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'chat-media' AND chat.media_can_write(name));

-- Deliberately no UPDATE and no DELETE policy: a file, once uploaded, cannot be
-- replaced or removed from the browser. Company chat is kept as a record.
