-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 15: tasks in chat
--   live task card on the message · "My tasks" list · new-task notice ·
--   reminders before and after the due date · the giver is told when a task is
--   late · proof and approval notices · approval reminders · superadmin lists
--
-- Apply after chat_14, as role postgres. Safe to re-run.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -1 -f chat_15_tasks.sql
--
-- The task itself stays where it always was: public.del_tasks (the Hub task
-- system), with its own rules for who may give, finish and approve a task. This
-- file only READS the del_* tables. Finishing a task (with proof) and approving
-- it go through the Hub's existing functions del-submit-task and del-verify-task.
--
-- Follow-ups are off until a superadmin switches them on (setting tasks_enabled).
-- They cover tasks made from a chat message, and every task created on or after
-- the day in setting tasks_from (filled in the first time follow-ups are on).
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO chat.settings (key, value) VALUES
  ('tasks_enabled', 'false'),
  ('tasks_from', 'null'),
  -- India time. weekly_day: 1 = Monday … 7 = Sunday.
  ('task_times', '{"evening": "18:00", "morning": "09:30", "weekly": "10:00", "weekly_day": 1,
                   "window_minutes": 60, "tell_giver_after_days": 2, "summary_after_days": 4,
                   "approval_after_days": 2}')
ON CONFLICT (key) DO NOTHING;

-- One row per task the chat follows. status = the status people were last told about.
CREATE TABLE IF NOT EXISTS chat.tasks (
  task_id         uuid PRIMARY KEY,           -- public.del_tasks.id
  message_id      uuid REFERENCES chat.messages(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES chat.conversations(id) ON DELETE SET NULL,
  status          text NOT NULL,
  status_at       timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_message_idx ON chat.tasks (message_id) WHERE message_id IS NOT NULL;
ALTER TABLE chat.tasks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.tasks FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.tasks TO service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- Helpers
-- ─────────────────────────────────────────────────────────────────────────────
-- The employee behind a login id (tasks store login ids).
CREATE OR REPLACE FUNCTION chat._emp_of(p_uid uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT e.id FROM public.employees e WHERE e.auth_user_id = p_uid ORDER BY e.is_active DESC, e.created_at LIMIT 1
$$;

CREATE OR REPLACE FUNCTION chat._name_of(p_emp uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE((SELECT e.name FROM public.employees e WHERE e.id = p_emp), 'Someone')
$$;

-- A company holiday or the weekly off: no task reminders on such a day.
CREATE OR REPLACE FUNCTION chat._day_off(p_day date)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM hr.holidays h WHERE h.holiday_date = p_day)
      OR COALESCE((SELECT extract(dow FROM p_day)::int = ANY (s.weekend_dows::int[]) FROM hr.attendance_settings s LIMIT 1),
                  extract(dow FROM p_day)::int = 0)
$$;

CREATE OR REPLACE FUNCTION chat._tasks_on()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._setting('tasks_enabled', 'false'::jsonb) = 'true'::jsonb
     AND chat._setting('mode', '"on"'::jsonb) #>> '{}' = 'on'
$$;

-- The page a task notice opens: the chat with the task list on top.
CREATE OR REPLACE FUNCTION chat._tasks_url(p_task uuid DEFAULT NULL)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT rtrim(chat._setting('hub_url', '"https://hub.hagerstone.com"'::jsonb) #>> '{}', '/')
         || '/chat?tasks=' || COALESCE(p_task::text, 'open')
$$;

-- "5 Jan" / "5 Jan, 4:30 pm"
CREATE OR REPLACE FUNCTION chat._due_text(p_date date, p_time time)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT pg_catalog.to_char(p_date, 'FMDD Mon')
         || CASE WHEN p_time IS NOT NULL THEN ', ' || pg_catalog.btrim(pg_catalog.to_char(p_time, 'FMHH12:MI am')) ELSE '' END
$$;

-- One task as the chat shows it. p_full adds the description, the proof and the
-- reason it was sent back: only for the two people of the task and superadmins.
CREATE OR REPLACE FUNCTION chat._task_json(t public.del_tasks, p_full boolean DEFAULT false)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
           'id', t.id,
           'title', t.title,
           'status', t.status,
           'team', t.role_group,
           'due_date', t.task_date,
           'due_time', pg_catalog.to_char(t.due_time, 'HH24:MI'),
           'to', chat._emp_of(t.assigned_to),
           'by', chat._emp_of(t.assigned_by),
           'on_behalf_of', t.on_behalf_of,
           'late_days', CASE WHEN t.status IN ('assigned', 'in_progress')
                             THEN GREATEST((now() AT TIME ZONE 'Asia/Kolkata')::date - t.task_date, 0) ELSE 0 END,
           'created_at', t.created_at,
           'submitted_at', t.submitted_at,
           'verified_at', t.verified_at,
           'message_id', k.message_id,
           'conversation_id', k.conversation_id)
         || CASE WHEN p_full THEN jsonb_build_object(
              'description', t.description,
              'reason', t.reject_reason,
              'proof', (SELECT jsonb_build_object('text', s.raw_text, 'files', s.attachments, 'at', s.created_at)
                          FROM public.del_submissions s WHERE s.task_id = t.id
                         ORDER BY s.created_at DESC LIMIT 1))
            ELSE '{}'::jsonb END
    FROM (SELECT 1) one
    LEFT JOIN chat.tasks k ON k.task_id = t.id
$$;

-- Is this a task the chat shows and follows? One made from a chat message, or
-- any task created on or after the day follow-ups began (setting tasks_from).
-- Older tasks stay in the Hub's own task screens only.
CREATE OR REPLACE FUNCTION chat._task_in_scope(t public.del_tasks)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM chat.tasks k WHERE k.task_id = t.id)
      OR COALESCE((t.created_at AT TIME ZONE 'Asia/Kolkata')::date
                  >= (NULLIF(chat._setting('tasks_from', 'null'::jsonb) #>> '{}', ''))::date, false)
$$;

-- Start following a task (does nothing if it is followed already).
CREATE OR REPLACE FUNCTION chat._task_adopt(p_task uuid, p_message uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_status text; v_conv uuid;
BEGIN
  SELECT d.status INTO v_status FROM public.del_tasks d WHERE d.id = p_task;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_message IS NOT NULL THEN
    SELECT m.conversation_id INTO v_conv FROM chat.messages m WHERE m.id = p_message;
  END IF;
  INSERT INTO chat.tasks (task_id, message_id, conversation_id, status)
  VALUES (p_task, p_message, v_conv, v_status)
  ON CONFLICT (task_id) DO UPDATE
    SET message_id = COALESCE(chat.tasks.message_id, EXCLUDED.message_id),
        conversation_id = COALESCE(chat.tasks.conversation_id, EXCLUDED.conversation_id);
END $$;

-- "You have a new task" to the person it is for. Once per task.
CREATE OR REPLACE FUNCTION chat._task_tell_new(p_task uuid)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE t public.del_tasks; v_to uuid; v_by uuid;
BEGIN
  IF NOT chat._tasks_on() THEN RETURN 0; END IF;
  SELECT * INTO t FROM public.del_tasks WHERE id = p_task;
  IF NOT FOUND OR t.is_archived OR t.status NOT IN ('assigned', 'in_progress') OR t.assigned_to = t.assigned_by THEN
    RETURN 0;
  END IF;
  v_to := chat._emp_of(t.assigned_to);
  v_by := chat._emp_of(t.assigned_by);
  IF v_to IS NULL OR NOT chat._allowed(v_to) THEN RETURN 0; END IF;
  RETURN chat._remind(v_to, 'task_new', (t.created_at AT TIME ZONE 'Asia/Kolkata')::date, t.id::text,
    'New task from ' || COALESCE(NULLIF(t.on_behalf_of, ''), chat._name_of(v_by)) || E':\n' || left(t.title, 500)
    || E'\n\nDue: ' || chat._due_text(t.task_date, t.due_time)
    || E'\nWhen it is done, tap Done and attach the proof (a photo, a file or a note).',
    chat._tasks_url(t.id), 'Open task', 'Tasks');
END $$;

-- Compares the task with what people were last told and sends what is new:
--   finished with proof → the giver    approved → the person
--   sent back           → the person   cancelled → the person
-- Everyone who can see the task card is told to draw it again.
CREATE OR REPLACE FUNCTION chat._task_sync(p_task uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  t public.del_tasks;
  k chat.tasks;
  v_to uuid; v_by uuid;
  v_day date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_waiting constant text[] := ARRAY['submitted', 'under_review'];
BEGIN
  SELECT * INTO k FROM chat.tasks WHERE task_id = p_task FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO t FROM public.del_tasks WHERE id = p_task;
  IF NOT FOUND OR t.status = k.status
     OR (t.status = ANY (v_waiting) AND k.status = ANY (v_waiting)) THEN   -- submitted → under_review is the same news
    IF FOUND AND t.status <> k.status THEN
      UPDATE chat.tasks SET status = t.status WHERE task_id = p_task;
    END IF;
    RETURN;
  END IF;
  UPDATE chat.tasks SET status = t.status, status_at = now() WHERE task_id = p_task;

  v_to := chat._emp_of(t.assigned_to);
  v_by := chat._emp_of(t.assigned_by);

  IF chat._tasks_on() AND NOT t.is_archived THEN
    IF t.status = ANY (v_waiting) THEN
      IF v_by IS DISTINCT FROM v_to AND chat._allowed(v_by) THEN
        PERFORM chat._remind(v_by, 'task_done', v_day,
          t.id::text || ':' || COALESCE(extract(epoch FROM t.submitted_at)::bigint::text, ''),
          chat._name_of(v_to) || E' says this task is done:\n' || left(t.title, 500)
          || E'\n\nOpen it to see the proof, then Approve or Send back.',
          chat._tasks_url(t.id), 'Check the proof', 'Tasks');
      END IF;
    ELSIF t.status IN ('completed', 'verified') THEN
      IF chat._allowed(v_to) THEN
        PERFORM chat._remind(v_to, 'task_approved', v_day, t.id::text,
          E'Approved \u2713\n' || left(t.title, 500), NULL, NULL, 'Tasks');
      END IF;
    ELSIF t.status IN ('assigned', 'in_progress') AND k.status = ANY (v_waiting) THEN
      IF chat._allowed(v_to) THEN
        PERFORM chat._remind(v_to, 'task_back', v_day,
          t.id::text || ':' || COALESCE(extract(epoch FROM t.verified_at)::bigint::text, ''),
          E'Sent back, please do it again:\n' || left(t.title, 500)
          || COALESCE(E'\n\nReason: ' || NULLIF(btrim(t.reject_reason), ''), ''),
          chat._tasks_url(t.id), 'Open task', 'Tasks');
      END IF;
    ELSIF t.status = 'cancelled' THEN
      IF v_by IS DISTINCT FROM v_to AND chat._allowed(v_to) THEN
        PERFORM chat._remind(v_to, 'task_cancelled', v_day, t.id::text,
          E'This task was cancelled, nothing more to do:\n' || left(t.title, 500), NULL, NULL, 'Tasks');
      END IF;
    END IF;
  END IF;

  PERFORM chat._send_to(v_to, 'task', jsonb_build_object('id', t.id, 'status', t.status));
  IF v_by IS DISTINCT FROM v_to THEN
    PERFORM chat._send_to(v_by, 'task', jsonb_build_object('id', t.id, 'status', t.status));
  END IF;
  IF k.conversation_id IS NOT NULL THEN
    PERFORM chat._fanout(k.conversation_id, 'task', jsonb_build_object('id', t.id, 'status', t.status));
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- For the browser
-- ─────────────────────────────────────────────────────────────────────────────
-- Puts the task card on the message a task was made from, starts following the
-- task and tells the person. (The task is made by the Hub's normal task screen.)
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
           'to', chat._emp_of(t.assigned_to),
           'by', v_me, 'at', now()))
   WHERE id = p_message;
  PERFORM chat._task_adopt(p_task, p_message);
  PERFORM chat._task_tell_new(p_task);
  RETURN chat._message_changed(p_message);
END $$;

-- My tasks: the ones I must do and the ones I gave. p_all (superadmin): everyone's.
-- Open tasks always; finished or cancelled ones for 14 days. Only tasks the chat
-- follows (see _task_in_scope), so years of old Hub tasks do not flood the list.
CREATE OR REPLACE FUNCTION chat.my_tasks(p_all boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me    uuid := chat._me();
  v_uid   uuid := (SELECT auth.uid());
  v_super boolean := chat._role_of(v_me) = 'superadmin';
  e       record;
BEGIN
  SELECT x.role, x.is_head, x.del_super INTO e FROM public.employees x WHERE x.id = v_me;
  RETURN jsonb_build_object(
    'enabled', chat._tasks_on(),
    'can_give', chat._work_tools(v_me),
    -- who may approve is the Hub's rule (del-verify-task): founder, admin, "del_super", or the head of the task's team
    'approve_all', e.role IN ('founder', 'admin') OR COALESCE(e.del_super, false),
    'head_of', CASE WHEN e.is_head THEN e.role END,
    'tasks', COALESCE((
      SELECT jsonb_agg(chat._task_json(t, true) ORDER BY t.task_date, t.created_at)
        FROM public.del_tasks t
       WHERE NOT t.is_archived
         AND (t.assigned_to = v_uid OR t.assigned_by = v_uid OR (COALESCE(p_all, false) AND v_super))
         AND chat._task_in_scope(t)
         AND (t.status IN ('assigned', 'in_progress', 'submitted', 'under_review')
              OR t.updated_at > now() - interval '14 days')), '[]'::jsonb));
END $$;

-- The task cards shown on messages: status and due date, for tasks I may see
-- (mine, given by me, on a message I can see, or any task for a superadmin).
CREATE OR REPLACE FUNCTION chat.task_cards(p_ids uuid[])
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me    uuid := chat._me();
  v_uid   uuid := (SELECT auth.uid());
  v_super boolean := chat._role_of(v_me) = 'superadmin';
BEGIN
  RETURN COALESCE((
    SELECT jsonb_agg(chat._task_json(t, false))
      FROM public.del_tasks t
     WHERE t.id = ANY ((COALESCE(p_ids, '{}'::uuid[]))[1:200])
       AND (t.assigned_to = v_uid OR t.assigned_by = v_uid OR v_super
            OR EXISTS (SELECT 1 FROM chat.tasks k
                        WHERE k.task_id = t.id AND k.message_id IS NOT NULL AND chat._can_see(k.message_id, v_me)))), '[]'::jsonb);
END $$;

-- Called by the app right after a task was made, finished, approved or sent back,
-- so the other person hears at once (the job below would tell them within a minute).
CREATE OR REPLACE FUNCTION chat.task_touch(p_task uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me    uuid := chat._me();
  v_uid   uuid := (SELECT auth.uid());
  t       public.del_tasks;
BEGIN
  SELECT * INTO t FROM public.del_tasks WHERE id = p_task;
  IF NOT FOUND OR NOT (t.assigned_to = v_uid OR t.assigned_by = v_uid OR chat._role_of(v_me) = 'superadmin') THEN
    RAISE EXCEPTION 'chat: task not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM chat._task_adopt(p_task, NULL);
  -- a task just made from the chat's own "New task" screen: tell the person (once per task)
  IF t.assigned_by = v_uid THEN
    PERFORM chat._task_tell_new(p_task);
  END IF;
  PERFORM chat._task_sync(p_task);
  SELECT * INTO t FROM public.del_tasks WHERE id = p_task;
  RETURN chat._task_json(t, true);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- The job (every minute)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._tasks_tick(p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cfg      jsonb := chat._setting('task_times', '{}'::jsonb);
  v_local  timestamp := p_now AT TIME ZONE 'Asia/Kolkata';
  v_day    date := v_local::date;
  v_win    int := COALESCE(NULLIF(cfg->>'window_minutes', '')::int, 60);
  v_giver  int := COALESCE(NULLIF(cfg->>'tell_giver_after_days', '')::int, 2);
  v_sum    int := COALESCE(NULLIF(cfg->>'summary_after_days', '')::int, 4);
  v_appr   int := COALESCE(NULLIF(cfg->>'approval_after_days', '')::int, 2);
  v_from   date;
  v_open   constant text[] := ARRAY['assigned', 'in_progress'];
  v_wait   constant text[] := ARRAY['submitted', 'under_review'];
  v_url    text := chat._tasks_url(NULL);
  r        record;
  v_text   text;
  v_late   text; v_n_late int; v_appr_text text; v_n_appr int;
  n_sync int := 0; n_new int := 0; n_sent int := 0;
BEGIN
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('chat.tasks')) THEN
    RETURN jsonb_build_object('skipped', 'already running');
  END IF;

  -- Status news for every task the chat follows (the card stays right even with follow-ups off).
  FOR r IN SELECT k.task_id FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id WHERE d.status <> k.status LOOP
    PERFORM chat._task_sync(r.task_id);
    n_sync := n_sync + 1;
  END LOOP;

  IF NOT chat._tasks_on() THEN RETURN jsonb_build_object('synced', n_sync, 'follow_ups', 'off'); END IF;

  -- The first run with follow-ups on: from today.
  IF jsonb_typeof(chat._setting('tasks_from', 'null'::jsonb)) <> 'string' THEN
    INSERT INTO chat.settings (key, value) VALUES ('tasks_from', to_jsonb(v_day::text))
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  END IF;
  v_from := (chat._setting('tasks_from', 'null'::jsonb) #>> '{}')::date;

  -- Tasks made in the Hub's own task screen: follow them too, and tell the person.
  FOR r IN SELECT d.id FROM public.del_tasks d
            WHERE NOT d.is_archived AND d.status = ANY (v_open || v_wait)
              AND (d.created_at AT TIME ZONE 'Asia/Kolkata')::date >= v_from
              AND NOT EXISTS (SELECT 1 FROM chat.tasks k WHERE k.task_id = d.id) LOOP
    PERFORM chat._task_adopt(r.id, NULL);
    n_new := n_new + chat._task_tell_new(r.id);
  END LOOP;

  -- The evening before: "due tomorrow" (one message per person).
  IF chat._in_window(v_local, cfg->>'evening', v_win) THEN
    FOR r IN SELECT chat._emp_of(d.assigned_to) AS emp,
                    string_agg('• ' || left(d.title, 200)
                               || CASE WHEN d.due_time IS NOT NULL THEN ' (by ' || btrim(to_char(d.due_time, 'FMHH12:MI am')) || ')' ELSE '' END,
                               E'\n' ORDER BY d.due_time NULLS LAST, d.created_at) AS list
               FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
              WHERE NOT d.is_archived AND d.status = ANY (v_open) AND d.task_date = v_day + 1
              GROUP BY 1 LOOP
      IF r.emp IS NOT NULL AND chat._allowed(r.emp) THEN
        n_sent := n_sent + chat._remind(r.emp, 'task_eve', v_day, '',
          left(E'Due tomorrow:\n' || r.list, 3900), v_url, 'Open my tasks', 'Tasks');
      END IF;
    END LOOP;
  END IF;

  -- At the due time, for a task that has one.
  FOR r IN SELECT d.id, d.title, chat._emp_of(d.assigned_to) AS emp
             FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
            WHERE NOT d.is_archived AND d.status = ANY (v_open) AND d.task_date = v_day AND d.due_time IS NOT NULL
              AND v_local >= v_day + d.due_time AND v_local < v_day + d.due_time + make_interval(mins => v_win) LOOP
    IF r.emp IS NOT NULL AND chat._allowed(r.emp) THEN
      n_sent := n_sent + chat._remind(r.emp, 'task_time', v_day, r.id::text,
        E'Due now:\n' || left(r.title, 500) || E'\n\nIf it is done, tap Done and attach the proof.',
        chat._tasks_url(r.id), 'Open task', 'Tasks');
    END IF;
  END LOOP;

  IF NOT chat._day_off(v_day) AND chat._in_window(v_local, cfg->>'morning', v_win) THEN
    -- Every working morning: what is late and what is due today (one message per person).
    FOR r IN SELECT chat._emp_of(d.assigned_to) AS emp,
                    string_agg('• ' || left(d.title, 200) || ' (' || (v_day - d.task_date) || CASE WHEN v_day - d.task_date = 1 THEN ' day late)' ELSE ' days late)' END,
                               E'\n' ORDER BY d.task_date) FILTER (WHERE d.task_date < v_day) AS late,
                    string_agg('• ' || left(d.title, 200)
                               || CASE WHEN d.due_time IS NOT NULL THEN ' (by ' || btrim(to_char(d.due_time, 'FMHH12:MI am')) || ')' ELSE '' END,
                               E'\n' ORDER BY d.due_time NULLS LAST) FILTER (WHERE d.task_date = v_day) AS today
               FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
              WHERE NOT d.is_archived AND d.status = ANY (v_open) AND d.task_date <= v_day
              GROUP BY 1 LOOP
      IF r.emp IS NOT NULL AND chat._allowed(r.emp) THEN
        v_text := COALESCE(E'Late, please finish and attach the proof:\n' || r.late, '')
               || CASE WHEN r.late IS NOT NULL AND r.today IS NOT NULL THEN E'\n\n' ELSE '' END
               || COALESCE(E'Due today:\n' || r.today, '');
        n_sent := n_sent + chat._remind(r.emp, 'task_morning', v_day, '', left(v_text, 3900), v_url, 'Open my tasks', 'Tasks');
      END IF;
    END LOOP;

    -- The giver is told once when a task is 2 days late.
    FOR r IN SELECT d.id, d.title, d.task_date, chat._emp_of(d.assigned_to) AS emp, chat._emp_of(d.assigned_by) AS giver
               FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
              WHERE NOT d.is_archived AND d.status = ANY (v_open) AND v_day - d.task_date >= v_giver
                AND d.assigned_by <> d.assigned_to LOOP
      IF r.giver IS NOT NULL AND chat._allowed(r.giver) THEN
        n_sent := n_sent + chat._remind(r.giver, 'task_late_giver', r.task_date, r.id::text,
          chat._name_of(r.emp) || ' has not finished this task, it is ' || (v_day - r.task_date) || E' days late:\n' || left(r.title, 500),
          chat._tasks_url(r.id), 'Open task', 'Tasks');
      END IF;
    END LOOP;

    -- Finished tasks waiting for the giver's answer (one message per giver, every morning).
    FOR r IN SELECT chat._emp_of(d.assigned_by) AS giver,
                    string_agg('• ' || left(d.title, 200) || ' — ' || chat._name_of(chat._emp_of(d.assigned_to))
                               || ', waiting ' || GREATEST((p_now::date - d.submitted_at::date), 0) || ' days',
                               E'\n' ORDER BY d.submitted_at) AS list
               FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
              WHERE NOT d.is_archived AND d.status = ANY (v_wait)
                AND d.submitted_at < p_now - make_interval(days => v_appr)
              GROUP BY 1 LOOP
      IF r.giver IS NOT NULL AND chat._allowed(r.giver) THEN
        n_sent := n_sent + chat._remind(r.giver, 'task_approve', v_day, '',
          left(E'Finished tasks waiting for your Approve or Send back:\n' || r.list, 3900), v_url, 'Open my tasks', 'Tasks');
      END IF;
    END LOOP;

    -- Superadmins: tasks 4 or more days late, and approvals waiting, in one message.
    SELECT count(*), string_agg('• ' || left(d.title, 120) || ' — ' || chat._name_of(chat._emp_of(d.assigned_to))
                                || ', ' || (v_day - d.task_date) || ' days late', E'\n' ORDER BY d.task_date)
      INTO v_n_late, v_late
      FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
     WHERE NOT d.is_archived AND d.status = ANY (v_open) AND v_day - d.task_date >= v_sum;
    SELECT count(*) INTO v_n_appr
      FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
     WHERE NOT d.is_archived AND d.status = ANY (v_wait) AND d.submitted_at < p_now - make_interval(days => v_appr);
    IF v_n_late > 0 OR v_n_appr > 0 THEN
      v_text := CASE WHEN v_n_late > 0 THEN 'Tasks ' || v_sum || ' or more days late: ' || v_n_late || E'\n' || v_late ELSE '' END
             || CASE WHEN v_n_late > 0 AND v_n_appr > 0 THEN E'\n\n' ELSE '' END
             || CASE WHEN v_n_appr > 0 THEN 'Finished tasks waiting for approval for more than ' || v_appr || ' days: ' || v_n_appr ELSE '' END;
      FOR r IN SELECT e.id FROM public.employees e
                WHERE e.is_active AND chat._role_of(e.id) = 'superadmin' AND chat._allowed(e.id) LOOP
        n_sent := n_sent + chat._remind(r.id, 'task_summary', v_day, '', left(v_text, 3900), v_url, 'Open tasks', 'Tasks');
      END LOOP;
    END IF;
  END IF;

  -- Once a week, superadmins: every approval still waiting, with who must answer.
  IF extract(isodow FROM v_day)::int = COALESCE(NULLIF(cfg->>'weekly_day', '')::int, 1)
     AND chat._in_window(v_local, cfg->>'weekly', v_win) THEN
    SELECT count(*), string_agg('• ' || left(d.title, 120) || ' — done by ' || chat._name_of(chat._emp_of(d.assigned_to))
                                || ', to be checked by ' || chat._name_of(chat._emp_of(d.assigned_by))
                                || ', waiting ' || GREATEST((p_now::date - d.submitted_at::date), 0) || ' days',
                                E'\n' ORDER BY d.submitted_at)
      INTO v_n_appr, v_appr_text
      FROM chat.tasks k JOIN public.del_tasks d ON d.id = k.task_id
     WHERE NOT d.is_archived AND d.status = ANY (v_wait);
    IF v_n_appr > 0 THEN
      FOR r IN SELECT e.id FROM public.employees e
                WHERE e.is_active AND chat._role_of(e.id) = 'superadmin' AND chat._allowed(e.id) LOOP
        n_sent := n_sent + chat._remind(r.id, 'task_weekly', v_day, '',
          left('Weekly list. Finished tasks still waiting for approval: ' || v_n_appr || E'\n' || v_appr_text, 3900),
          v_url, 'Open tasks', 'Tasks');
      END LOOP;
    END IF;
  END IF;

  RETURN jsonb_build_object('synced', n_sync, 'new', n_new, 'sent', n_sent);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat tasks tick failed: %', SQLERRM;
  RETURN jsonb_build_object('error', SQLERRM);
END $$;

-- For the superadmin screen: the switch, the times and the numbers.
CREATE OR REPLACE FUNCTION chat.admin_tasks()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me  uuid := chat._require_superadmin();
  v_day date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  RETURN jsonb_build_object(
    'enabled', chat._setting('tasks_enabled', 'false'::jsonb),
    'from', chat._setting('tasks_from', 'null'::jsonb),
    'times', chat._setting('task_times', '{}'::jsonb),
    'followed', (SELECT count(*) FROM chat.tasks),
    -- open tasks from before follow-ups began: not shown in chat, not reminded
    'older', (SELECT count(*) FROM public.del_tasks d
               WHERE NOT d.is_archived AND d.status IN ('assigned', 'in_progress', 'submitted', 'under_review')
                 AND NOT chat._task_in_scope(d)),
    'open', (SELECT count(*) FROM public.del_tasks d WHERE NOT d.is_archived AND d.status IN ('assigned', 'in_progress')),
    'late', (SELECT count(*) FROM public.del_tasks d WHERE NOT d.is_archived AND d.status IN ('assigned', 'in_progress') AND d.task_date < v_day),
    'waiting', (SELECT count(*) FROM public.del_tasks d WHERE NOT d.is_archived AND d.status IN ('submitted', 'under_review')),
    'sent_today', COALESCE((SELECT jsonb_object_agg(x.kind, x.n)
                              FROM (SELECT l.kind, count(*) AS n FROM chat.reminder_log l
                                     WHERE l.day = v_day AND l.kind LIKE 'task\_%' GROUP BY l.kind) x), '{}'::jsonb));
END $$;

-- More checks for the settings door (chat_14 made the door).
CREATE OR REPLACE FUNCTION chat._check_setting(p_key text, p_value jsonb)
RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE x text;
BEGIN
  IF p_key = 'reminders' THEN
    IF jsonb_typeof(p_value) <> 'object' OR jsonb_typeof(COALESCE(p_value->'punch_in', '[]'::jsonb)) <> 'array' THEN
      RAISE EXCEPTION 'chat: the reminder settings are not valid' USING ERRCODE = '22023';
    END IF;
    FOR x IN SELECT v FROM jsonb_array_elements_text(COALESCE(p_value->'punch_in', '[]'::jsonb)) v
             UNION ALL SELECT p_value->>'hr_list' WHERE p_value->>'hr_list' IS NOT NULL
             UNION ALL SELECT p_value->>'punch_out' WHERE p_value->>'punch_out' IS NOT NULL LOOP
      IF x !~ '^([01]?\d|2[0-3]):[0-5]\d$' THEN
        RAISE EXCEPTION 'chat: write each time like 10:00 or 19:30' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    IF jsonb_array_length(COALESCE(p_value->'punch_in', '[]'::jsonb)) > 6 THEN
      RAISE EXCEPTION 'chat: at most 6 punch-in reminders a day' USING ERRCODE = '22023';
    END IF;
  ELSIF p_key = 'task_times' THEN
    IF jsonb_typeof(p_value) <> 'object' THEN
      RAISE EXCEPTION 'chat: the task settings are not valid' USING ERRCODE = '22023';
    END IF;
    FOR x IN SELECT p_value->>k FROM unnest(ARRAY['evening', 'morning', 'weekly']) k WHERE p_value->>k IS NOT NULL LOOP
      IF x !~ '^([01]?\d|2[0-3]):[0-5]\d$' THEN
        RAISE EXCEPTION 'chat: write each time like 10:00 or 19:30' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    FOR x IN SELECT p_value->>k FROM unnest(ARRAY['weekly_day', 'window_minutes', 'tell_giver_after_days',
                                                  'summary_after_days', 'approval_after_days']) k
              WHERE p_value->>k IS NOT NULL LOOP
      IF x !~ '^\d{1,3}$' THEN
        RAISE EXCEPTION 'chat: the task settings are not valid' USING ERRCODE = '22023';
      END IF;
    END LOOP;
  ELSIF p_key = 'tasks_from' THEN
    IF NOT (p_value = 'null'::jsonb OR (jsonb_typeof(p_value) = 'string' AND (p_value #>> '{}') ~ '^\d{4}-\d{2}-\d{2}$')) THEN
      RAISE EXCEPTION 'chat: choose a date' USING ERRCODE = '22023';
    END IF;
  ELSIF p_key = 'attendance_url' THEN
    IF jsonb_typeof(p_value) <> 'string' OR (p_value #>> '{}') !~ '^https://[^\s<>"]+$' THEN
      RAISE EXCEPTION 'chat: the attendance page must be an https address' USING ERRCODE = '22023';
    END IF;
  ELSIF p_key IN ('reminders_enabled', 'tasks_enabled') THEN
    IF jsonb_typeof(p_value) <> 'boolean' THEN
      RAISE EXCEPTION 'chat: this switch is on or off' USING ERRCODE = '22023';
    END IF;
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Job and grants
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-tasks') THEN
    PERFORM cron.unschedule('chat-tasks');
  END IF;
  PERFORM cron.schedule('chat-tasks', '* * * * *', 'SELECT chat._tasks_tick()');
END $$;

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
