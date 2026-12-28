-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 99: security and behaviour tests
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept
-- and no realtime event leaves the database. Safe on the live server.
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -q -f chat_99_rls_tests.sql
-- Every check prints "ok: …". Any failure stops the run with "TEST FAILED".
--
-- It borrows five real active employees as actors (a superadmin, a head and
-- three ordinary members); their data is untouched because of the rollback.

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

-- Actors ----------------------------------------------------------------------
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

-- Become one of the actors (what PostgREST does for a logged-in request).
CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;

-- 1. Private chat, idempotent send ------------------------------------------------
SELECT pg_temp.act('a');
DO $$
DECLARE v_dm uuid; v_m uuid := gen_random_uuid(); j jsonb;
BEGIN
  v_dm := chat.start_dm(current_setting('t.b')::uuid);
  PERFORM set_config('t.dm', v_dm::text, false), set_config('t.m1', v_m::text, false);
  IF chat.start_dm(current_setting('t.b')::uuid) <> v_dm THEN RAISE EXCEPTION 'TEST FAILED: start_dm made a second chat'; END IF;
  j := chat.send_message(v_m, v_dm, 'text', '  hello  ');
  IF (j->>'seq')::int <> 1 OR j->>'body' <> 'hello' THEN RAISE EXCEPTION 'TEST FAILED: first message wrong: %', j; END IF;
  j := chat.send_message(v_m, v_dm, 'text', 'hello');           -- retry of the same id
  IF (j->>'seq')::int <> 1 THEN RAISE EXCEPTION 'TEST FAILED: retry created a new message'; END IF;
  j := chat.send_message(gen_random_uuid(), v_dm, 'text', 'second');
  IF (j->>'seq')::int <> 2 THEN RAISE EXCEPTION 'TEST FAILED: seq not running'; END IF;
  RAISE NOTICE 'ok: private chat created once, send is idempotent, seq runs 1,2';
END $$;

-- 2. An outsider cannot read, send or look up the chat ------------------------------
SELECT pg_temp.act('c');
DO $$ BEGIN
  PERFORM chat.get_messages(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: outsider read a private chat';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: outsider cannot read a private chat'; END $$;
DO $$ BEGIN
  PERFORM chat.send_message(gen_random_uuid(), current_setting('t.dm')::uuid, 'text', 'intruder');
  RAISE EXCEPTION 'TEST FAILED: outsider sent into a private chat';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: outsider cannot send into a private chat'; END $$;
DO $$ BEGIN
  PERFORM chat.get_conversation(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: outsider opened chat details';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: outsider cannot open chat details'; END $$;
DO $$ BEGIN
  PERFORM count(*) FROM chat.messages;
  RAISE EXCEPTION 'TEST FAILED: browser role read the messages table directly';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: tables cannot be read directly'; END $$;
DO $$ BEGIN
  IF jsonb_array_length(chat.list_conversations()) <> 0 AND
     EXISTS (SELECT 1 FROM jsonb_array_elements(chat.list_conversations()) x WHERE x->>'id' = current_setting('t.dm')) THEN
    RAISE EXCEPTION 'TEST FAILED: outsider sees the chat in their list';
  END IF;
  RAISE NOTICE 'ok: outsider does not see the chat in their list';
END $$;

-- 3. Ticks: delivered then read ---------------------------------------------------
SELECT pg_temp.act('b');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.get_conversation(current_setting('t.dm')::uuid);
  IF (j->>'unread')::int <> 2 THEN RAISE EXCEPTION 'TEST FAILED: unread should be 2, got %', j->>'unread'; END IF;
  PERFORM chat.mark_delivered();
END $$;
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb := chat.get_conversation(current_setting('t.dm')::uuid);
BEGIN
  IF (j->>'others_delivered_seq')::int <> 2 OR (j->>'others_read_seq')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: expected double grey ticks, got %', j; END IF;
  RAISE NOTICE 'ok: after delivery the sender sees double grey ticks';
END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN PERFORM chat.mark_read(current_setting('t.dm')::uuid); END $$;
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb := chat.get_conversation(current_setting('t.dm')::uuid); info jsonb;
BEGIN
  IF (j->>'others_read_seq')::int <> 2 THEN RAISE EXCEPTION 'TEST FAILED: expected blue ticks, got %', j; END IF;
  info := chat.message_info(current_setting('t.m1')::uuid);
  IF info->0->>'read_at' IS NULL OR info->0->>'delivered_at' IS NULL THEN
    RAISE EXCEPTION 'TEST FAILED: message info has no times: %', info; END IF;
  RAISE NOTICE 'ok: after reading the sender sees blue ticks, message info has both times';
END $$;

-- 4. Edit and delete rules ----------------------------------------------------------
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM chat.edit_message(current_setting('t.m1')::uuid, 'changed by someone else');
  RAISE EXCEPTION 'TEST FAILED: edited another person''s message';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: cannot edit another person''s message'; END $$;
DO $$ BEGIN
  PERFORM chat.delete_message(current_setting('t.m1')::uuid, true);
  RAISE EXCEPTION 'TEST FAILED: deleted another person''s message for everyone';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: cannot delete another person''s message for everyone'; END $$;
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb := chat.edit_message(current_setting('t.m1')::uuid, 'hello (edited)');
BEGIN
  IF j->>'body' <> 'hello (edited)' OR j->>'edited_at' IS NULL OR (j->>'edited_by_admin')::boolean THEN
    RAISE EXCEPTION 'TEST FAILED: own edit wrong: %', j; END IF;
  RAISE NOTICE 'ok: own message edited inside the window';
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM chat.message_audit WHERE message_id = current_setting('t.m1')::uuid AND action = 'edit' AND old_body = 'hello') THEN
    RAISE EXCEPTION 'TEST FAILED: edit did not keep the original'; END IF;
  RAISE NOTICE 'ok: the original text is kept in the audit table';
  UPDATE chat.messages SET created_at = now() - interval '20 minutes' WHERE id = current_setting('t.m1')::uuid;
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.edit_message(current_setting('t.m1')::uuid, 'too late');
  RAISE EXCEPTION 'TEST FAILED: edited after 15 minutes';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: cannot edit after 15 minutes'; END $$;
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.delete_message(current_setting('t.m1')::uuid, true);       -- 20 min old: still inside 2 days
  IF NOT (j->>'deleted')::boolean OR j->>'body' IS NOT NULL THEN RAISE EXCEPTION 'TEST FAILED: delete for everyone wrong: %', j; END IF;
  RAISE NOTICE 'ok: own message deleted for everyone, text no longer returned';
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM chat.messages WHERE id = current_setting('t.m1')::uuid AND body = 'hello (edited)' AND deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'TEST FAILED: deleted message was not kept in the database'; END IF;
  RAISE NOTICE 'ok: deleted message is still stored (nothing is hard-deleted)';
END $$;

-- 5. Groups: who can create, post, add --------------------------------------------
SELECT pg_temp.act('a');
DO $$ BEGIN
  PERFORM chat.create_group('Should not work', ARRAY[current_setting('t.b')::uuid]);
  RAISE EXCEPTION 'TEST FAILED: a normal member created a group';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: a normal member cannot create a group'; END $$;
SELECT pg_temp.act('head');
DO $$
DECLARE g uuid;
BEGIN
  g := chat.create_group('Test group', ARRAY[current_setting('t.a')::uuid, current_setting('t.b')::uuid]);
  PERFORM set_config('t.g', g::text, false);
  RAISE NOTICE 'ok: a chat admin created a group';
END $$;
SELECT pg_temp.act('c');
DO $$ BEGIN
  PERFORM chat.send_message(gen_random_uuid(), current_setting('t.g')::uuid, 'text', 'not a member');
  RAISE EXCEPTION 'TEST FAILED: non-member posted in a group';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: a non-member cannot post in a group'; END $$;
DO $$ BEGIN
  IF chat.rt_can_join('chat:conv:' || current_setting('t.g')) THEN RAISE EXCEPTION 'TEST FAILED: non-member may join the typing channel'; END IF;
  IF chat.rt_can_join('chat:conv:not-a-uuid') OR chat.rt_can_join('other:topic') THEN RAISE EXCEPTION 'TEST FAILED: bad topic accepted'; END IF;
  RAISE NOTICE 'ok: a non-member cannot join the group''s realtime channel';
END $$;
SELECT pg_temp.act('a');
DO $$
DECLARE v_m uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('t.gm', v_m::text, false);
  PERFORM chat.send_message(v_m, current_setting('t.g')::uuid, 'text', 'site update @B',
                            NULL, ARRAY[current_setting('t.b')::uuid, current_setting('t.c')::uuid]);
  IF NOT chat.rt_can_join('chat:conv:' || current_setting('t.g')) THEN RAISE EXCEPTION 'TEST FAILED: member cannot join the typing channel'; END IF;
END $$;
DO $$ BEGIN
  PERFORM chat.add_members(current_setting('t.g')::uuid, ARRAY[current_setting('t.c')::uuid], true);
  RAISE EXCEPTION 'TEST FAILED: a normal member added someone';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: a normal member cannot add people'; END $$;
SELECT pg_temp.act('b');
DO $$
DECLARE j jsonb := chat.get_conversation(current_setting('t.g')::uuid);
BEGIN
  IF NOT (j->>'unread_mention')::boolean OR (j->>'unread')::int <> 1 THEN
    RAISE EXCEPTION 'TEST FAILED: mention not flagged for the mentioned person: %', j; END IF;
  RAISE NOTICE 'ok: @mention is flagged for the mentioned person';
END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM chat.mentions WHERE message_id = current_setting('t.gm')::uuid AND employee_id = current_setting('t.c')::uuid) THEN
    RAISE EXCEPTION 'TEST FAILED: a non-member was recorded as mentioned'; END IF;
  RAISE NOTICE 'ok: mentioning someone outside the group is ignored';
END $$;

-- 6. Adding with / without history --------------------------------------------------
SELECT pg_temp.act('head');
DO $$ BEGIN
  IF chat.add_members(current_setting('t.g')::uuid, ARRAY[current_setting('t.c')::uuid], false) <> 1 THEN
    RAISE EXCEPTION 'TEST FAILED: add_members did not add'; END IF;
END $$;
SELECT pg_temp.act('c');
DO $$
DECLARE j jsonb := chat.get_messages(current_setting('t.g')::uuid);
BEGIN
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(j) x WHERE x->>'id' = current_setting('t.gm')) THEN
    RAISE EXCEPTION 'TEST FAILED: person added without history can see older messages'; END IF;
  IF jsonb_array_length(j) <> 1 THEN RAISE EXCEPTION 'TEST FAILED: expected only the "added" notice, got %', jsonb_array_length(j); END IF;
  IF (chat.get_conversation(current_setting('t.g')::uuid)->>'unread')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: new member starts with unread messages'; END IF;
  RAISE NOTICE 'ok: added "without earlier messages" sees nothing older, starts at zero unread';
END $$;

-- 7. Only admins can post ---------------------------------------------------------
SELECT pg_temp.act('head');
DO $$ BEGIN PERFORM chat.update_group(current_setting('t.g')::uuid, NULL, NULL, true); END $$;
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM chat.send_message(gen_random_uuid(), current_setting('t.g')::uuid, 'text', 'may I?');
  RAISE EXCEPTION 'TEST FAILED: member posted in an admins-only group';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: members cannot post in an admins-only group'; END $$;
SELECT pg_temp.act('head');
DO $$ BEGIN
  PERFORM chat.send_message(gen_random_uuid(), current_setting('t.g')::uuid, 'text', 'notice from admin');
  PERFORM chat.update_group(current_setting('t.g')::uuid, NULL, NULL, false);
  RAISE NOTICE 'ok: the group admin can post in an admins-only group';
END $$;

-- 8. Superadmin: groups open, private chats only through the audit door ------------
SELECT pg_temp.act('sa');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.get_messages(current_setting('t.g')::uuid);
  IF jsonb_array_length(j) = 0 THEN RAISE EXCEPTION 'TEST FAILED: superadmin cannot read a group'; END IF;
  j := chat.edit_message(current_setting('t.gm')::uuid, 'site update (corrected)');
  IF NOT (j->>'edited_by_admin')::boolean THEN RAISE EXCEPTION 'TEST FAILED: admin edit not labelled'; END IF;
  RAISE NOTICE 'ok: superadmin reads any group and edits a message, labelled as edited by admin';
END $$;
DO $$ BEGIN
  PERFORM chat.get_messages(current_setting('t.dm')::uuid);
  RAISE EXCEPTION 'TEST FAILED: superadmin read a private chat without the audit door';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: superadmin cannot read a private chat directly'; END $$;
DO $$
DECLARE j jsonb;
BEGIN
  IF chat.audit_open(current_setting('t.dm')::uuid) <> 'infinity' THEN RAISE EXCEPTION 'TEST FAILED: the access has a time limit'; END IF;
  j := chat.get_messages(current_setting('t.dm')::uuid);
  IF jsonb_array_length(j) <> 2 THEN RAISE EXCEPTION 'TEST FAILED: audit access did not open the chat'; END IF;
  j := chat.delete_message((j->1->>'id')::uuid, true);
  IF NOT (j->>'deleted_by_admin')::boolean THEN RAISE EXCEPTION 'TEST FAILED: admin delete not labelled'; END IF;
  RAISE NOTICE 'ok: a superadmin opens a private chat without a reason or time limit, and can delete a message';
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(chat.admin_overview()->'audit_log') x
                  WHERE x->>'conversation_id' = current_setting('t.dm')) THEN
    RAISE EXCEPTION 'TEST FAILED: opening a private chat was not logged'; END IF;
  RAISE NOTICE 'ok: opening a private chat is written to the audit log';
END $$;
SELECT pg_temp.act('head');
DO $$ BEGIN
  PERFORM chat.audit_open(current_setting('t.dm')::uuid, 'I am only a chat admin');
  RAISE EXCEPTION 'TEST FAILED: a chat admin used the audit door';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: only a superadmin can use the audit door'; END $$;
DO $$ BEGIN
  PERFORM chat.set_user_role(current_setting('t.a')::uuid, 'superadmin');
  RAISE EXCEPTION 'TEST FAILED: a chat admin changed roles';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: only a superadmin can change chat roles'; END $$;

-- 9. Delete for me, leave rules ----------------------------------------------------
SELECT pg_temp.act('b');
DO $$
DECLARE before_n int; after_n int;
BEGIN
  before_n := jsonb_array_length(chat.get_messages(current_setting('t.g')::uuid));
  PERFORM chat.delete_message(current_setting('t.gm')::uuid, false);
  after_n := jsonb_array_length(chat.get_messages(current_setting('t.g')::uuid));
  IF after_n <> before_n - 1 THEN RAISE EXCEPTION 'TEST FAILED: delete for me did not hide the message'; END IF;
END $$;
SELECT pg_temp.act('a');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(chat.get_messages(current_setting('t.g')::uuid)) x
                  WHERE x->>'id' = current_setting('t.gm') AND NOT (x->>'deleted')::boolean) THEN
    RAISE EXCEPTION 'TEST FAILED: delete for me removed the message for others'; END IF;
  RAISE NOTICE 'ok: "delete for me" hides it only for that person';
  PERFORM chat.leave_group(current_setting('t.g')::uuid);
END $$;
DO $$ BEGIN
  PERFORM chat.send_message(gen_random_uuid(), current_setting('t.g')::uuid, 'text', 'after leaving');
  RAISE EXCEPTION 'TEST FAILED: posted after leaving the group';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: after leaving a group you cannot post in it'; END $$;
RESET ROLE;
UPDATE chat.conversations SET origin = 'auto_team', origin_key = 'test-only' WHERE id = current_setting('t.g')::uuid;
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM chat.leave_group(current_setting('t.g')::uuid);
  RAISE EXCEPTION 'TEST FAILED: left an automatic group';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: automatic (company/team/project) groups cannot be left'; END $$;

-- 10. Kill switch --------------------------------------------------------------------
RESET ROLE;
UPDATE chat.settings SET value = '"read_only"' WHERE key = 'mode';
SELECT pg_temp.act('b');
DO $$ BEGIN
  PERFORM chat.send_message(gen_random_uuid(), current_setting('t.dm')::uuid, 'text', 'while read-only');
  RAISE EXCEPTION 'TEST FAILED: sent while chat is read-only';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM LIKE 'TEST FAILED%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: the kill switch stops sending';
END $$;
DO $$ BEGIN
  IF jsonb_array_length(chat.get_messages(current_setting('t.dm')::uuid)) = 0 THEN
    RAISE EXCEPTION 'TEST FAILED: reading is blocked in read-only mode'; END IF;
  RAISE NOTICE 'ok: reading still works in read-only mode';
END $$;

-- 11. Not logged in --------------------------------------------------------------------
RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$ BEGIN
  PERFORM chat.bootstrap();
  RAISE EXCEPTION 'TEST FAILED: a visitor who is not logged in called the chat API';
EXCEPTION WHEN insufficient_privilege THEN RAISE NOTICE 'ok: nothing is callable without a login'; END $$;

-- 12. Realtime events were queued ---------------------------------------------------
RESET ROLE;
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM realtime.messages
   WHERE topic IN ('chat:user:' || current_setting('t.a_uid'), 'chat:user:' || current_setting('t.b_uid')) AND private;
  IF n = 0 THEN RAISE EXCEPTION 'TEST FAILED: no realtime events were queued'; END IF;
  RAISE NOTICE 'ok: % realtime events queued for the two test people (discarded by the rollback)', n;
END $$;

SELECT 'ALL CHAT TESTS PASSED' AS result;
ROLLBACK;
