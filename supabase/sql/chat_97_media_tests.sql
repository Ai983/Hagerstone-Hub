-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 97: who may upload and open files
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept
-- and no realtime event leaves the database. Safe on the live server.
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -q -f chat_97_media_tests.sql
-- It tests the two functions the storage policies call (chat.media_can_read /
-- chat.media_can_write) and the attachment rules of chat.send_message. No real
-- file is uploaded. Every check prints "ok: …"; a failure stops with "TEST FAILED".

BEGIN;

-- The tests borrow real employees as actors: open the pilot lock for this
-- transaction only (the ROLLBACK at the end puts it back).
UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';

-- Nobody has to be a chat admin on the live system: lend one ordinary member that role.
INSERT INTO chat.user_roles (employee_id, role)
SELECT e.id, 'admin' FROM public.employees e
 WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
   AND NOT (chat._setting('auto_groups_exclude', '[]'::jsonb) ? e.id::text)
 ORDER BY e.created_at DESC LIMIT 1;

-- Actors: a superadmin, a head (chat admin) and three ordinary members -----------
DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a','b','c'];
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'admin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.head', r.id::text, false), set_config('t.head_uid', r.auth_user_id::text, false);
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
            ORDER BY e.created_at LIMIT 3 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 3 OR current_setting('t.sa', true) IS NULL OR current_setting('t.head', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need a superadmin, an admin and three members';
  END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;

CREATE FUNCTION pg_temp.expect(ok boolean, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'TEST FAILED: %', what; END IF;
  RAISE NOTICE 'ok: %', what;
END $$;

CREATE FUNCTION pg_temp.file(path text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_array(jsonb_build_object(
    'path', path, 'name', 'photo.jpg', 'mime', 'image/jpeg', 'size', 123456, 'w', 1200, 'h', 900, 'thumb', 'data:image/jpeg;base64,AAAA'))
$$;

-- 1. Private chat: uploading ---------------------------------------------------------
SELECT pg_temp.act('a');
DO $$
DECLARE v_dm uuid := chat.start_dm(current_setting('t.b')::uuid); v_m uuid := gen_random_uuid(); p text;
BEGIN
  p := v_dm || '/' || v_m || '/photo.jpg';
  PERFORM set_config('t.dm', v_dm::text, false), set_config('t.m', v_m::text, false), set_config('t.p', p, false);
  PERFORM pg_temp.expect(chat.media_can_write(p), 'a member may upload into their own chat');
  PERFORM pg_temp.expect(chat.media_can_read(p), 'the uploader can see the file before the message is sent');
  PERFORM pg_temp.expect(NOT chat.media_can_write(v_dm || '/' || v_m || '/setup.EXE'), 'a program file is refused');
  PERFORM pg_temp.expect(NOT chat.media_can_write(v_dm || '/' || v_m || '/a/b.jpg'), 'a path with extra folders is refused');
  PERFORM pg_temp.expect(NOT chat.media_can_write(v_dm || '/photo.jpg'), 'a path without a message folder is refused');
  PERFORM pg_temp.expect(NOT chat.media_can_write(gen_random_uuid() || '/' || v_m || '/photo.jpg'), 'a chat that is not mine is refused');
  PERFORM pg_temp.expect(NOT chat.media_can_write(NULL), 'an empty path is refused');
END $$;

SELECT pg_temp.act('c');
DO $$ BEGIN
  PERFORM pg_temp.expect(NOT chat.media_can_write(current_setting('t.p')), 'an outsider cannot upload into a private chat');
  PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p')), 'an outsider cannot open a file that is still uploading');
END $$;

-- 2. Sending the message that carries the file -----------------------------------------
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb; v_dm uuid := current_setting('t.dm')::uuid; v_m uuid := current_setting('t.m')::uuid; p text := current_setting('t.p');
BEGIN
  BEGIN
    PERFORM chat.send_message(gen_random_uuid(), v_dm, 'image', 'no file');
    RAISE EXCEPTION 'TEST FAILED: a photo message without a file was accepted';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: a photo message without a file is refused'; END;
  BEGIN
    PERFORM chat.send_message(gen_random_uuid(), v_dm, 'image', NULL, p_attachments => pg_temp.file(p));
    RAISE EXCEPTION 'TEST FAILED: a message pointed at another message''s file';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: a message cannot point at another message''s file'; END;
  BEGIN
    PERFORM chat.send_message(v_m, v_dm, 'image', NULL, p_attachments => pg_temp.file(gen_random_uuid() || '/' || v_m || '/photo.jpg'));
    RAISE EXCEPTION 'TEST FAILED: a message pointed at another chat''s folder';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: a message cannot point at another chat''s folder'; END;

  j := chat.send_message(v_m, v_dm, 'image', 'site photo', p_attachments => pg_temp.file(p));
  PERFORM pg_temp.expect(j->>'kind' = 'image' AND j->'attachments'->0->>'path' = p AND (j->'attachments'->0->>'w')::int = 1200,
                         'the photo message is saved with its file details');
  PERFORM pg_temp.expect(NOT chat.media_can_write(v_dm || '/' || v_m || '/extra.jpg'), 'nobody can add a file to a message already sent');
  PERFORM pg_temp.expect(chat.media_can_read(p), 'the sender can open the file');
END $$;

SELECT pg_temp.act('b');
DO $$ BEGIN PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.p')), 'the other person in the chat can open the file'); END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p')), 'an outsider cannot open the file'); END $$;
SELECT pg_temp.act('sa');
DO $$ BEGIN PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p')), 'a superadmin cannot open a private chat''s file without an audit grant'); END $$;

-- 3. Delete for everyone closes the file ------------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.delete_message(current_setting('t.m')::uuid, true);
  PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p')), 'after delete-for-everyone the sender cannot open the file');
END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p')), 'after delete-for-everyone the other person cannot open it either'); END $$;

-- 4. Group: history choice, moderator, announcements, leaving -----------------------------
SELECT pg_temp.act('head');
DO $$
DECLARE g uuid; m1 uuid := gen_random_uuid(); m2 uuid := gen_random_uuid();
BEGIN
  g := chat.create_group('Media test group', ARRAY[current_setting('t.a')::uuid]);
  PERFORM set_config('t.g', g::text, false),
          set_config('t.p1', g || '/' || m1 || '/old.jpg', false),
          set_config('t.p2', g || '/' || m2 || '/new.jpg', false);
  PERFORM chat.send_message(m1, g, 'image', NULL, p_attachments => pg_temp.file(g || '/' || m1 || '/old.jpg'));
  PERFORM chat.add_members(g, ARRAY[current_setting('t.b')::uuid], false);     -- "show earlier messages" = No
  PERFORM chat.send_message(m2, g, 'image', NULL, p_attachments => pg_temp.file(g || '/' || m2 || '/new.jpg'));
END $$;

SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p1')), 'added without history: cannot open a file sent before joining');
  PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.p2')), 'added without history: can open a file sent after joining');
  PERFORM pg_temp.expect(chat.media_can_write(current_setting('t.g') || '/' || gen_random_uuid() || '/drawing.pdf'), 'a group member may upload');
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.p1')) AND chat.media_can_read(current_setting('t.p2')), 'an earlier member can open both files');
END $$;
SELECT pg_temp.act('sa');
DO $$ BEGIN
  PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.p1')), 'a superadmin can open a group''s file (moderation)');
  PERFORM pg_temp.expect(NOT chat.media_can_write(current_setting('t.g') || '/' || gen_random_uuid() || '/x.jpg'), 'a superadmin who is not in the group cannot upload into it');
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p2')), 'someone outside the group cannot open its files'); END $$;

SELECT pg_temp.act('head');
DO $$ BEGIN PERFORM chat.update_group(current_setting('t.g')::uuid, p_only_admins_post => true); END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN PERFORM pg_temp.expect(NOT chat.media_can_write(current_setting('t.g') || '/' || gen_random_uuid() || '/x.jpg'), 'announcement group: a member cannot upload'); END $$;
SELECT pg_temp.act('head');
DO $$
DECLARE g uuid := current_setting('t.g')::uuid; m3 uuid := gen_random_uuid();
BEGIN
  PERFORM pg_temp.expect(chat.media_can_write(g || '/' || gen_random_uuid() || '/x.jpg'), 'announcement group: a group admin can upload');
  PERFORM chat.remove_member(g, current_setting('t.a')::uuid);
  PERFORM set_config('t.p3', g || '/' || m3 || '/after.jpg', false);
  PERFORM chat.send_message(m3, g, 'image', NULL, p_attachments => pg_temp.file(g || '/' || m3 || '/after.jpg'));
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.p2')), 'removed from the group: files from before are still open');
  PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p3')), 'removed from the group: cannot open files sent afterwards');
  PERFORM pg_temp.expect(NOT chat.media_can_write(current_setting('t.g') || '/' || gen_random_uuid() || '/x.jpg'), 'removed from the group: cannot upload');
END $$;

-- 4a. Media, links and docs screen --------------------------------------------------------------
SELECT pg_temp.act('head');
DO $$
DECLARE g uuid := current_setting('t.g')::uuid; d uuid := gen_random_uuid(); j jsonb;
BEGIN
  PERFORM chat.send_message(gen_random_uuid(), g, 'text', 'Drawing is here: https://example.com/drawing.pdf please check');
  PERFORM chat.send_message(gen_random_uuid(), g, 'text', 'no link in this one');
  PERFORM chat.send_message(d, g, 'file', NULL, p_attachments => pg_temp.file(g || '/' || d || '/boq.xlsx'));
  j := chat.list_media(g, 'media');
  PERFORM pg_temp.expect(jsonb_array_length(j) = 3, 'gallery: a member since the start sees all 3 photos');
  PERFORM pg_temp.expect((j->0->>'seq')::bigint > (j->2->>'seq')::bigint, 'gallery: newest first');
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(g, 'docs')) = 1, 'gallery: documents are listed apart');
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(g, 'links')) = 1, 'gallery: only messages with a link are listed as links');
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(g, 'media', (j->0->>'seq')::bigint, 1)) = 1
                     AND chat.list_media(g, 'media', (j->0->>'seq')::bigint, 1)->0->>'id' = j->1->>'id', 'gallery: older pages work');
  BEGIN
    PERFORM chat.list_media(g, 'everything');
    RAISE EXCEPTION 'TEST FAILED: unknown gallery list accepted';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: an unknown gallery list is refused'; END;
END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(current_setting('t.g')::uuid, 'media')) = 2, 'gallery: added without history, the earlier photo is not listed');
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(current_setting('t.g')::uuid, 'media')) = 2, 'gallery: removed from the group, later photos are not listed');
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(current_setting('t.g')::uuid, 'docs')) = 0, 'gallery: nor later documents');
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN
  BEGIN
    PERFORM chat.list_media(current_setting('t.g')::uuid, 'media');
    RAISE EXCEPTION 'TEST FAILED: an outsider listed a group''s photos';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: someone outside the group cannot list its photos'; END;
END $$;
SELECT pg_temp.act('head');
DO $$
DECLARE g uuid := current_setting('t.g')::uuid; extra uuid := gen_random_uuid();
BEGIN
  PERFORM chat.send_message(extra, g, 'image', NULL, p_attachments => pg_temp.file(g || '/' || extra || '/extra.jpg'));
  PERFORM pg_temp.expect(chat.list_media(g, 'media')->0->>'id' = extra::text, 'gallery: a new photo appears first');
  PERFORM chat.delete_message(extra, true);
  PERFORM pg_temp.expect(jsonb_array_length(chat.list_media(g, 'media')) = 3, 'gallery: a photo deleted for everyone leaves the gallery');
END $$;

-- 4b. Profile photos and group photos ---------------------------------------------------------
SELECT pg_temp.act('a');
DO $$
DECLARE mine text := 'profiles/' || current_setting('t.a') || '/' || replace(gen_random_uuid()::text, '-', '') || '.jpg'; j jsonb;
BEGIN
  PERFORM pg_temp.expect(chat.media_can_write(mine), 'a person can upload a photo into their own profile folder');
  PERFORM pg_temp.expect(NOT chat.media_can_write('profiles/' || current_setting('t.b') || '/x.jpg'), 'but not into another person''s folder');
  PERFORM pg_temp.expect(NOT chat.media_can_write('profiles/' || current_setting('t.a') || '/x.exe')
                     AND NOT chat.media_can_write('profiles/' || current_setting('t.a') || '/x.pdf'), 'a profile photo must be a picture');
  PERFORM pg_temp.expect(NOT chat.media_can_write('profiles/' || current_setting('t.a') || '/../' || current_setting('t.b') || '/x.jpg')
                     AND NOT chat.media_can_write('profiles/' || current_setting('t.a') || '/sub/x.jpg'), 'no way out of the own folder');
  j := chat.update_profile(p_about => '  At site until 6 pm  ', p_avatar_path => mine);
  PERFORM pg_temp.expect(j->>'about' = 'At site until 6 pm' AND j->>'avatar_path' = mine, 'the photo and the about line are saved');
  PERFORM set_config('t.photo', mine, false);
  BEGIN
    PERFORM chat.update_profile(p_avatar_path => 'profiles/' || current_setting('t.b') || '/x.jpg');
    RAISE EXCEPTION 'TEST FAILED: used another person''s photo';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: another person''s photo cannot be set as one''s own'; END;
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN
  PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.photo')), 'everyone in chat can see a profile photo');
  PERFORM pg_temp.expect(EXISTS (SELECT 1 FROM jsonb_array_elements(chat.directory()) p
                                  WHERE p->>'id' = current_setting('t.a') AND p->>'avatar_path' = current_setting('t.photo')),
                         'the photo is in the directory other people load');
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  BEGIN
    PERFORM chat.update_group(current_setting('t.g')::uuid, p_avatar_path => current_setting('t.g') || '/' || gen_random_uuid() || '/group-photo.jpg');
    RAISE EXCEPTION 'TEST FAILED: an ordinary member changed the group photo';
  EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: an ordinary member cannot change the group photo'; END;
END $$;
SELECT pg_temp.act('head');
DO $$
DECLARE p text := current_setting('t.g') || '/' || gen_random_uuid() || '/group-photo.jpg';
BEGIN
  PERFORM pg_temp.expect(chat.media_can_write(p), 'a group admin can upload a group photo');
  PERFORM chat.update_group(current_setting('t.g')::uuid, p_avatar_path => p);
  PERFORM pg_temp.expect((chat.get_conversation(current_setting('t.g')::uuid))->>'avatar_path' = p, 'the group photo is saved');
  PERFORM pg_temp.expect(chat.media_can_read(p), 'members can see the group photo');
  BEGIN
    PERFORM chat.update_group(current_setting('t.g')::uuid, p_avatar_path => gen_random_uuid() || '/' || gen_random_uuid() || '/x.jpg');
    RAISE EXCEPTION 'TEST FAILED: a file from another chat was used as the group photo';
  EXCEPTION WHEN invalid_parameter_value THEN RAISE NOTICE 'ok: a file from another chat cannot be the group photo'; END;
  PERFORM chat.update_group(current_setting('t.g')::uuid, p_avatar_path => '');
  PERFORM pg_temp.expect((chat.get_conversation(current_setting('t.g')::uuid))->>'avatar_path' IS NULL, 'the group photo can be removed');
END $$;

-- 5. Read-only switch -----------------------------------------------------------------------
RESET ROLE;
UPDATE chat.settings SET value = '"read_only"' WHERE key = 'mode';
SELECT pg_temp.act('head');
DO $$ BEGIN
  PERFORM pg_temp.expect(NOT chat.media_can_write(current_setting('t.g') || '/' || gen_random_uuid() || '/x.jpg'), 'chat switched to read-only: nobody can upload');
  PERFORM pg_temp.expect(chat.media_can_read(current_setting('t.p3')), 'chat switched to read-only: files can still be opened');
END $$;

-- 6. A visitor who is not signed in -----------------------------------------------------------
RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
DO $$ BEGIN
  PERFORM pg_temp.expect(NOT chat.media_can_read(current_setting('t.p3')) AND NOT chat.media_can_write(current_setting('t.p3')),
                         'with no login, nothing can be opened or uploaded');
  RAISE NOTICE 'ALL MEDIA TESTS PASSED';
END $$;

ROLLBACK;
