-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat: 98: tests for the automatic groups (chat_04_auto_groups.sql)
-- Runs inside ONE transaction and ends with ROLLBACK: nothing is kept and no
-- realtime event leaves the database. Touches only the chat schema. Safe on live.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_98_auto_group_tests.sql
-- ═════════════════════════════════════════════════════════════════════════════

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

-- Actors: a superadmin, a chat admin (head), and an ordinary member who is in a team group.
DO $$
DECLARE r record;
BEGIN
  PERFORM chat._sync_auto_groups();

  SELECT p.employee_id AS id, e.auth_user_id INTO r FROM chat._auto_people() p
    JOIN public.employees e ON e.id = p.employee_id
   WHERE p.chat_role = 'superadmin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);

  SELECT p.employee_id AS id, e.auth_user_id INTO r FROM chat._auto_people() p
    JOIN public.employees e ON e.id = p.employee_id
   WHERE p.chat_role = 'admin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.head', r.id::text, false), set_config('t.head_uid', r.auth_user_id::text, false);

  SELECT p.employee_id AS id, e.auth_user_id, c.id AS team_conv INTO r FROM chat._auto_people() p
    JOIN public.employees e ON e.id = p.employee_id
    JOIN chat.conversations c ON c.origin = 'auto_team' AND c.team = p.hub_role
   WHERE p.chat_role = 'member' AND NOT p.is_head ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.a', r.id::text, false), set_config('t.a_uid', r.auth_user_id::text, false),
          set_config('t.team', r.team_conv::text, false);

  PERFORM set_config('t.company', (SELECT id::text FROM chat.conversations WHERE origin = 'auto_company'), false);
  PERFORM set_config('t.project', (SELECT id::text FROM chat.conversations c WHERE origin = 'auto_project'
                                     AND NOT EXISTS (SELECT 1 FROM chat.members m WHERE m.conversation_id = c.id)
                                   ORDER BY title LIMIT 1), false);
  IF current_setting('t.sa', true) IS NULL OR current_setting('t.head', true) IS NULL
     OR current_setting('t.a', true) IS NULL OR current_setting('t.company', true) IS NULL
     OR current_setting('t.project', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need a superadmin, an admin, a team member, the company group and an empty project group';
  END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;

-- 1. Everyone is in Announcements and in their team group -----------------------
DO $$
DECLARE missing int; wrong int;
BEGIN
  SELECT count(*) INTO missing FROM chat._auto_people() p
   WHERE NOT chat._is_active_member(current_setting('t.company')::uuid, p.employee_id);
  IF missing > 0 THEN RAISE EXCEPTION 'TEST FAILED: % people are missing from Announcements', missing; END IF;

  SELECT count(*) INTO missing FROM chat._auto_people() p
    JOIN chat.conversations c ON c.origin = 'auto_team' AND c.team = p.hub_role
   WHERE NOT chat._is_active_member(c.id, p.employee_id);
  IF missing > 0 THEN RAISE EXCEPTION 'TEST FAILED: % people are missing from their team group', missing; END IF;

  SELECT count(*) INTO wrong FROM chat.members m
    JOIN chat.conversations c ON c.id = m.conversation_id AND c.origin = 'auto_team'
    JOIN public.employees e ON e.id = m.employee_id
   WHERE m.left_at IS NULL AND e.role <> c.team AND chat._group_role_for(e.id) = 'member';
  IF wrong > 0 THEN RAISE EXCEPTION 'TEST FAILED: % people are in a team group that is not their team', wrong; END IF;
  RAISE NOTICE 'ok: every eligible person is in Announcements and in their own team group only';

  SELECT count(*) INTO missing FROM chat._auto_people() p
    CROSS JOIN chat.conversations c
   WHERE p.chat_role IN ('superadmin', 'admin') AND c.origin IN ('auto_company', 'auto_team')
     AND NOT EXISTS (SELECT 1 FROM chat.members m WHERE m.conversation_id = c.id AND m.employee_id = p.employee_id
                        AND m.left_at IS NULL AND m.role = 'admin');
  IF missing > 0 THEN RAISE EXCEPTION 'TEST FAILED: % times a superadmin or chat admin is not group admin', missing; END IF;
  RAISE NOTICE 'ok: every superadmin and chat admin is group admin of Announcements and all team groups';
END $$;

-- 2. Announcements: a member reads but cannot post; an admin can -----------------
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.get_conversation(current_setting('t.company')::uuid);
  IF NOT (j->>'is_member')::boolean OR (j->>'can_manage')::boolean OR (j->>'unread')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: member view of Announcements is wrong: %', j; END IF;
  BEGIN
    PERFORM chat.send_message(gen_random_uuid(), current_setting('t.company')::uuid, 'text', 'can I post?');
    RAISE EXCEPTION 'TEST FAILED: an ordinary member posted in Announcements';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RAISE NOTICE 'ok: a member is in Announcements, starts with nothing unread, and cannot post there';
END $$;
SELECT pg_temp.act('head');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.send_message(gen_random_uuid(), current_setting('t.company')::uuid, 'text', 'Office closed on Friday', NULL, NULL, true);
  IF j->>'body' <> 'Office closed on Friday' THEN RAISE EXCEPTION 'TEST FAILED: admin could not post in Announcements'; END IF;
  RAISE NOTICE 'ok: a chat admin can post an announcement';
END $$;
SELECT pg_temp.act('a');
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.get_conversation(current_setting('t.company')::uuid);
  IF (j->>'unread')::int <> 1 OR NOT (j->>'unread_mention')::boolean THEN
    RAISE EXCEPTION 'TEST FAILED: the announcement did not show as unread with @all: %', j; END IF;
  RAISE NOTICE 'ok: the announcement reaches the member as 1 unread with an @all mark';
END $$;

-- 3. Nobody can leave a company or team group; a member cannot run the sync ------
DO $$ BEGIN
  BEGIN
    PERFORM chat.leave_group(current_setting('t.company')::uuid);
    RAISE EXCEPTION 'TEST FAILED: a member left Announcements';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM chat.leave_group(current_setting('t.team')::uuid);
    RAISE EXCEPTION 'TEST FAILED: a member left their team group';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM chat.sync_groups_now();
    RAISE EXCEPTION 'TEST FAILED: a member ran the group sync';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN
    PERFORM chat._sync_auto_groups();
    RAISE EXCEPTION 'TEST FAILED: a member called the internal sync function';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RAISE NOTICE 'ok: company and team groups cannot be left, and only a superadmin can run the sync';
END $$;

-- 4. A member can talk in their team group ---------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  j := chat.send_message(gen_random_uuid(), current_setting('t.team')::uuid, 'text', 'hello team');
  IF j->>'body' <> 'hello team' THEN RAISE EXCEPTION 'TEST FAILED: member could not post in the team group'; END IF;
  RAISE NOTICE 'ok: a member can post in their team group';
END $$;

-- 5. Project groups: empty and invisible until a superadmin adds people ----------
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM jsonb_array_elements(chat.list_conversations()) x WHERE x->>'origin' = 'auto_project';
  IF n <> 0 THEN RAISE EXCEPTION 'TEST FAILED: a member sees % project groups they were never added to', n; END IF;
  BEGIN
    PERFORM chat.get_messages(current_setting('t.project')::uuid);
    RAISE EXCEPTION 'TEST FAILED: a member read a project group they are not in';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RAISE NOTICE 'ok: project groups are invisible to people who are not in them';
END $$;
SELECT pg_temp.act('sa');
DO $$
DECLARE r jsonb;
BEGIN
  r := chat.sync_groups_now();
  IF (r->>'groups_created')::int <> 0 OR (r->>'people_added')::int <> 0 OR (r->>'people_removed')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: a second sync changed something: %', r; END IF;
  IF chat.add_members(current_setting('t.project')::uuid, ARRAY[current_setting('t.a')::uuid], true) <> 1 THEN
    RAISE EXCEPTION 'TEST FAILED: superadmin could not add a person to a project group'; END IF;
  RAISE NOTICE 'ok: a superadmin can run the sync (nothing to change) and add people to a project group';
END $$;
SELECT pg_temp.act('a');
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM jsonb_array_elements(chat.list_conversations()) x WHERE x->>'id' = current_setting('t.project');
  IF n <> 1 THEN RAISE EXCEPTION 'TEST FAILED: the added member does not see the project group'; END IF;
  BEGIN
    PERFORM chat.leave_group(current_setting('t.project')::uuid);
    RAISE EXCEPTION 'TEST FAILED: a member left a project group';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RAISE NOTICE 'ok: the added member sees the project group and cannot leave it';
END $$;

-- 6. The sync takes a person out and puts them back (using the exclude list) ------
RESET ROLE;
DO $$
DECLARE r jsonb; v_a uuid := current_setting('t.a')::uuid; j jsonb;
BEGIN
  UPDATE chat.settings SET value = value || to_jsonb(v_a::text) WHERE key = 'auto_groups_exclude';
  r := chat._sync_auto_groups();
  IF (r->>'people_removed')::int <> 2 THEN RAISE EXCEPTION 'TEST FAILED: expected 2 removals (company + team), got %', r; END IF;
  IF chat._is_active_member(current_setting('t.company')::uuid, v_a) OR chat._is_active_member(current_setting('t.team')::uuid, v_a) THEN
    RAISE EXCEPTION 'TEST FAILED: the person is still in the automatic groups'; END IF;
  IF NOT chat._is_active_member(current_setting('t.project')::uuid, v_a) THEN
    RAISE EXCEPTION 'TEST FAILED: the sync removed someone from a project group (it must not)'; END IF;

  UPDATE chat.settings SET value = value - v_a::text WHERE key = 'auto_groups_exclude';
  r := chat._sync_auto_groups();
  IF (r->>'people_added')::int <> 2 THEN RAISE EXCEPTION 'TEST FAILED: expected 2 re-adds, got %', r; END IF;
  j := chat._conv_json(current_setting('t.company')::uuid, v_a);
  IF NOT (j->>'is_member')::boolean OR (j->>'has_left')::boolean OR (j->>'unread')::int <> 0 THEN
    RAISE EXCEPTION 'TEST FAILED: the person was not put back cleanly: %', j; END IF;
  RAISE NOTICE 'ok: the sync removes a person who no longer qualifies, leaves project groups alone, and puts them back with nothing unread';
END $$;

-- 7. A person removed by hand from a team group comes back at the next sync -------
SELECT pg_temp.act('sa');
DO $$ BEGIN PERFORM chat.remove_member(current_setting('t.team')::uuid, current_setting('t.a')::uuid); END $$;
RESET ROLE;
DO $$
DECLARE r jsonb;
BEGIN
  r := chat._sync_auto_groups();
  IF (r->>'people_added')::int <> 1 OR NOT chat._is_active_member(current_setting('t.team')::uuid, current_setting('t.a')::uuid) THEN
    RAISE EXCEPTION 'TEST FAILED: the team group did not come back in step with the Hub: %', r; END IF;
  RAISE NOTICE 'ok: team groups always come back in step with the Hub';
END $$;

-- 8. Group admins: made by hand they stay; superadmins come by themselves ---------
SELECT pg_temp.act('sa');
DO $$ BEGIN PERFORM chat.set_member_role(current_setting('t.team')::uuid, current_setting('t.a')::uuid, 'admin'); END $$;
RESET ROLE;
DO $$
DECLARE missing int; v_a uuid := current_setting('t.a')::uuid; v_team uuid := current_setting('t.team')::uuid;
BEGIN
  PERFORM chat._sync_auto_groups();
  IF NOT EXISTS (SELECT 1 FROM chat.members WHERE conversation_id = v_team AND employee_id = v_a AND role = 'admin') THEN
    RAISE EXCEPTION 'TEST FAILED: the sync took away a group admin made by hand'; END IF;
  RAISE NOTICE 'ok: a superadmin makes a member group admin, and the sync leaves it so';
  SELECT count(*) INTO missing FROM chat._auto_people() p
   WHERE p.chat_role IN ('superadmin', 'admin')
     AND NOT EXISTS (SELECT 1 FROM chat.members m WHERE m.conversation_id = current_setting('t.project')::uuid
                        AND m.employee_id = p.employee_id AND m.left_at IS NULL AND m.role = 'admin');
  IF missing > 0 THEN RAISE EXCEPTION 'TEST FAILED: % superadmins are not group admin of a project group in use', missing; END IF;
  IF EXISTS (SELECT 1 FROM chat.conversations c JOIN chat.members m ON m.conversation_id = c.id AND m.left_at IS NULL
              WHERE c.origin = 'auto_project' GROUP BY c.id HAVING bool_and(chat._group_role_for(m.employee_id) = 'admin')) THEN
    RAISE EXCEPTION 'TEST FAILED: superadmins were put into an empty project group'; END IF;
  RAISE NOTICE 'ok: superadmins join a project group as group admin once it has a member, not before';
END $$;

-- 9. A role change reaches the groups at once -------------------------------------
SELECT pg_temp.act('sa');
DO $$ BEGIN PERFORM chat.set_user_role(current_setting('t.head')::uuid, 'member'); END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM chat.members m JOIN chat.conversations c ON c.id = m.conversation_id
              WHERE m.employee_id = current_setting('t.head')::uuid AND c.origin LIKE 'auto_%' AND m.role = 'admin' AND m.left_at IS NULL)
     OR (SELECT count(*) FROM chat.members m JOIN chat.conversations c ON c.id = m.conversation_id
          WHERE m.employee_id = current_setting('t.head')::uuid AND c.origin = 'auto_team' AND m.left_at IS NULL) > 1 THEN
    RAISE EXCEPTION 'TEST FAILED: a former chat admin kept group rights'; END IF;
  RAISE NOTICE 'ok: a former chat admin loses the group admin mark and the other teams'' groups at once';
END $$;

-- 10. Switch --------------------------------------------------------------------
DO $$
DECLARE r jsonb;
BEGIN
  UPDATE chat.settings SET value = 'false' WHERE key = 'auto_groups';
  r := chat._sync_auto_groups();
  IF r->>'skipped' IS NULL THEN RAISE EXCEPTION 'TEST FAILED: the sync ran while switched off'; END IF;
  RAISE NOTICE 'ok: the sync can be paused with one setting';
END $$;

SELECT 'ALL AUTO GROUP TESTS PASSED' AS result;
ROLLBACK;
