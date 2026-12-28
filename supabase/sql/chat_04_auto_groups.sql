-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat: automatic groups
--
--   1. "Hagerstone Announcements"  everyone; only chat admins and superadmins post.
--   2. One group per Hub team      built from employees.role (Design Team, Site Engineer
--                                  Team, ...) for every role with at least 2 people.
--                                  employees.department is NOT used: on this database it
--                                  holds locations (Head Office, site names), not functions.
--   3. One group per active project  from public.projects (category = 'project'). They start
--                                  empty: the Hub has no project team list, so a superadmin
--                                  adds the people. Nobody sees an empty group.
--   Superadmins and chat admins are in all of these as group admin (in a project group from
--   the moment it has its first member). They can make anyone else group admin by hand.
--
-- A job runs every 10 minutes and keeps 1 and 2 in step with the Hub: a new joiner is
-- added, a role change moves the person, a deactivated person is taken out. It never
-- touches public.employees or any other table outside the chat schema.
--
-- Apply on the live server as postgres (atomic):
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -1 -f chat_04_auto_groups.sql
-- Safe to run again.
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO chat.settings (key, value) VALUES
  ('auto_groups',   'true'),   -- false pauses the sync
  ('auto_team_min', '2'),      -- a team group is made for a role with at least this many people
  -- People the sync leaves alone (test logins). A jsonb array of employee ids.
  ('auto_groups_exclude', (
     SELECT COALESCE(jsonb_agg(e.id), '[]'::jsonb) FROM public.employees e
      WHERE e.email IN ('chat.test1@hagerstone.com', 'chat.test2@hagerstone.com')
         OR e.name = 'Attendance Test'))
ON CONFLICT (key) DO NOTHING;

-- Who counts for automatic groups: active, has a login, not on the exclude list.
CREATE OR REPLACE FUNCTION chat._auto_people()
RETURNS TABLE (employee_id uuid, hub_role text, is_head boolean, chat_role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT e.id, e.role, e.is_head, chat._role_of(e.id)
    FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL
     AND NOT (chat._setting('auto_groups_exclude', '[]'::jsonb) ? e.id::text)
$$;

CREATE OR REPLACE FUNCTION chat._sync_auto_groups()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_min     int := COALESCE((chat._setting('auto_team_min', '2') #>> '{}')::int, 2);
  v_id      uuid;
  r         record;
  v_created int := 0;
  v_added   int := 0;
  v_removed int := 0;
  v_changed uuid[] := '{}';
BEGIN
  IF (chat._setting('auto_groups', 'true') #>> '{}') <> 'true' THEN
    RETURN jsonb_build_object('skipped', 'switched off');
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('chat._sync_auto_groups', 0)) THEN
    RETURN jsonb_build_object('skipped', 'already running');
  END IF;

  -- ── 1. Make sure the groups exist ─────────────────────────────────────────
  v_id := NULL;
  INSERT INTO chat.conversations (type, title, description, origin, origin_key, only_admins_post)
  VALUES ('group', 'Hagerstone Announcements',
          'Company announcements for everyone. Only admins can post here.',
          'auto_company', 'company', true)
  ON CONFLICT (origin, origin_key) WHERE origin <> 'manual' DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    PERFORM chat._system_message(v_id, NULL, 'auto_created', jsonb_build_object('kind', 'company'));
    v_created := v_created + 1;
  END IF;

  FOR r IN
    SELECT ro.id, ro.label
      FROM public.roles ro
     WHERE (SELECT count(*) FROM chat._auto_people() p WHERE p.hub_role = ro.id) >= v_min
       AND NOT EXISTS (SELECT 1 FROM chat.conversations c
                        WHERE c.origin = 'auto_team' AND c.origin_key = ro.id)
     ORDER BY ro.label
  LOOP
    INSERT INTO chat.conversations (type, title, description, origin, origin_key, team)
    VALUES ('group', left(r.label || ' Team', 100),
            'Everyone in ' || r.label || '. Members are kept up to date from the Hub.',
            'auto_team', r.id, r.id)
    RETURNING id INTO v_id;
    PERFORM chat._system_message(v_id, NULL, 'auto_created', jsonb_build_object('kind', 'team'));
    v_created := v_created + 1;
  END LOOP;

  FOR r IN
    SELECT p.id, COALESCE(NULLIF(btrim(p.name), ''), NULLIF(btrim(p.code), ''), 'Project') AS name
      FROM public.projects p
     WHERE p.is_active AND p.category = 'project'
       AND NOT EXISTS (SELECT 1 FROM chat.conversations c
                        WHERE c.origin = 'auto_project' AND c.origin_key = p.id::text)
     ORDER BY 2
  LOOP
    INSERT INTO chat.conversations (type, title, description, origin, origin_key, project_id)
    VALUES ('group', left(r.name, 100), 'Project group for ' || r.name || '.',
            'auto_project', r.id::text, r.id)
    RETURNING id INTO v_id;
    PERFORM chat._system_message(v_id, NULL, 'auto_created', jsonb_build_object('kind', 'project'));
    v_created := v_created + 1;
  END LOOP;

  -- ── 2. Add people who should be in a company / team group and are not ─────
  -- They see the earlier messages, but start with nothing marked unread.
  FOR r IN
    WITH people AS MATERIALIZED (SELECT * FROM chat._auto_people())
    SELECT c.id AS conv, c.last_seq, p.employee_id,
           p.chat_role IN ('superadmin', 'admin') AS lead
      FROM chat.conversations c
      JOIN people p ON c.origin = 'auto_company'
                    OR (c.origin = 'auto_team' AND (c.team = p.hub_role OR p.chat_role IN ('superadmin', 'admin')))
                    OR (c.origin = 'auto_project' AND p.chat_role IN ('superadmin', 'admin')
                        AND EXISTS (SELECT 1 FROM chat.members x WHERE x.conversation_id = c.id AND x.left_at IS NULL))
      LEFT JOIN chat.members m ON m.conversation_id = c.id AND m.employee_id = p.employee_id
     WHERE c.origin IN ('auto_company', 'auto_team', 'auto_project')
       AND (m.employee_id IS NULL OR m.left_at IS NOT NULL)
  LOOP
    INSERT INTO chat.members AS mm
           (conversation_id, employee_id, role, history_from_seq, last_read_seq, last_delivered_seq)
    VALUES (r.conv, r.employee_id, CASE WHEN r.lead THEN 'admin' ELSE 'member' END, 0, r.last_seq, r.last_seq)
    ON CONFLICT (conversation_id, employee_id) DO UPDATE
       SET left_at = NULL, left_seq = NULL, joined_at = now(), added_by = NULL, role = EXCLUDED.role,
           last_read_seq = EXCLUDED.last_read_seq, last_delivered_seq = EXCLUDED.last_delivered_seq;
    PERFORM chat._send_to(r.employee_id, 'conversation',
                          jsonb_build_object('conversation_id', r.conv, 'reason', 'added'));
    v_added := v_added + 1;
    v_changed := array_append(v_changed, r.conv);
  END LOOP;

  -- ── 3. Keep "who can post / manage" right ────────────────────────────────
  -- Superadmins and chat admins are group admin in every group they are in.
  -- Everyone else is left as set by hand ("Make group admin").
  FOR r IN
    SELECT m.conversation_id AS conv, m.employee_id
      FROM chat.members m
      JOIN chat.conversations c ON c.id = m.conversation_id AND c.type = 'group' AND c.origin <> 'bot'
      JOIN chat._auto_people() p ON p.employee_id = m.employee_id AND p.chat_role IN ('superadmin', 'admin')
     WHERE m.left_at IS NULL AND m.role <> 'admin'
  LOOP
    UPDATE chat.members SET role = 'admin'
     WHERE conversation_id = r.conv AND employee_id = r.employee_id;
    v_changed := array_append(v_changed, r.conv);
  END LOOP;

  -- ── 4. Take out people who no longer belong in a company / team group ─────
  -- (left the company, moved to another team, or put on the exclude list).
  FOR r IN
    SELECT m.conversation_id AS conv, m.employee_id
      FROM chat.members m
      JOIN chat.conversations c ON c.id = m.conversation_id AND c.origin IN ('auto_company', 'auto_team')
     WHERE m.left_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM chat._auto_people() p
                        WHERE p.employee_id = m.employee_id
                          AND (c.origin = 'auto_company' OR p.hub_role = c.team
                               OR p.chat_role IN ('superadmin', 'admin')))
  LOOP
    PERFORM chat._send_to(r.employee_id, 'conversation',
                          jsonb_build_object('conversation_id', r.conv, 'reason', 'removed'));
    PERFORM chat._leave(r.conv, r.employee_id);
    v_removed := v_removed + 1;
    v_changed := array_append(v_changed, r.conv);
  END LOOP;

  -- Tell the people in each changed group once, so open screens refresh.
  FOR r IN SELECT DISTINCT unnest(v_changed) AS conv LOOP
    PERFORM chat._fanout(r.conv, 'conversation',
                         jsonb_build_object('conversation_id', r.conv, 'reason', 'members'));
  END LOOP;

  RETURN jsonb_build_object('groups_created', v_created, 'people_added', v_added, 'people_removed', v_removed);
END $$;

-- "Sync groups now" button in the chat admin screen.
CREATE OR REPLACE FUNCTION chat.sync_groups_now()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM chat._require_superadmin();
  RETURN chat._sync_auto_groups();
END $$;

REVOKE ALL ON FUNCTION chat._auto_people()       FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION chat._sync_auto_groups()  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION chat.sync_groups_now()    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION chat.sync_groups_now() TO authenticated;

-- Every 10 minutes. Scheduling again under the same name replaces the job.
SELECT cron.schedule('chat-auto-groups', '*/10 * * * *', 'SELECT chat._sync_auto_groups()');
