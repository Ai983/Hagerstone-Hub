-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 14: automatic reminders in each person's "Hagerstone Bot" chat
--   not punched in · list for HR · not checked out · punch saved without location
--
-- Apply after chat_01 … chat_13, as role postgres. Safe to re-run.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -1 -f chat_14_reminders.sql
--
-- Nothing is sent until a superadmin switches it on (setting reminders_enabled,
-- Chat admin > Reminders). This file only READS the attendance tables in the hr
-- schema; it changes nothing outside the chat schema.
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO chat.settings (key, value) VALUES
  ('reminders_enabled', 'false'),
  -- India time. punch_in: one reminder at each time. window_minutes: how long after a
  -- time a reminder may still go out (so a job that was down does not send at midnight).
  ('reminders', '{"punch_in": ["10:00", "11:00"], "hr_list": "11:15", "hr_people": [],
                  "punch_out": "19:30", "no_location": true, "window_minutes": 45}'),
  ('attendance_url', '"https://hr-hiring-automation.vercel.app/attend.html"')
ON CONFLICT (key) DO NOTHING;

-- One row per reminder sent. The unique rule is what stops a second copy.
CREATE TABLE IF NOT EXISTS chat.reminder_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        text NOT NULL,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  day         date NOT NULL,
  slot        text NOT NULL DEFAULT '',
  message_id  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, employee_id, day, slot)
);
CREATE INDEX IF NOT EXISTS reminder_log_day_idx ON chat.reminder_log (day, kind);
ALTER TABLE chat.reminder_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.reminder_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.reminder_log TO service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- Helpers
-- ─────────────────────────────────────────────────────────────────────────────
-- Sends one reminder unless the same one (kind + person + day + slot) already went.
-- Returns 1 when it was sent, 0 when it was a repeat or could not be sent.
-- Never raises: one person's failure must not stop the others.
CREATE OR REPLACE FUNCTION chat._remind(
  p_employee uuid, p_kind text, p_day date, p_slot text, p_text text,
  p_link text DEFAULT NULL, p_label text DEFAULT NULL, p_bot text DEFAULT NULL)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_log bigint; v_msg jsonb;
BEGIN
  INSERT INTO chat.reminder_log (kind, employee_id, day, slot)
  VALUES (p_kind, p_employee, p_day, COALESCE(p_slot, ''))
  ON CONFLICT (kind, employee_id, day, slot) DO NOTHING
  RETURNING id INTO v_log;
  IF v_log IS NULL THEN RETURN 0; END IF;
  v_msg := chat._bot_post(p_employee, NULL, p_text, p_link, p_label, p_bot, NULL);
  UPDATE chat.reminder_log SET message_id = (v_msg->>'id')::uuid WHERE id = v_log;
  RETURN 1;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat reminder % for % failed: %', p_kind, p_employee, SQLERRM;
  RETURN 0;          -- the log row is undone with the failed post, so the next run tries again
END $$;

-- Is "now" inside the sending time for a reminder set for p_at (India time)?
CREATE OR REPLACE FUNCTION chat._in_window(p_local timestamp, p_at text, p_minutes int)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE v_start timestamp;
BEGIN
  IF p_at IS NULL OR p_at !~ '^\d{1,2}:\d{2}$' THEN RETURN false; END IF;
  v_start := p_local::date + p_at::time;
  RETURN p_local >= v_start AND p_local < v_start + make_interval(mins => GREATEST(COALESCE(p_minutes, 45), 5));
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END $$;

-- Everyone who is expected to mark attendance, with what they did on p_day.
--   day_off  = a company holiday, or the weekly off for a person who does not work that day
--   on_leave = a leave that covers the day, applied (pending) or approved
CREATE OR REPLACE FUNCTION chat._attendance_day(p_day date)
RETURNS TABLE (employee_id uuid, name text, first_in timestamptz, last_in timestamptz, last_out timestamptz,
               on_leave boolean, day_off boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH b AS (
    SELECT (p_day::timestamp AT TIME ZONE 'Asia/Kolkata') AS d0,
           ((p_day + 1)::timestamp AT TIME ZONE 'Asia/Kolkata') AS d1,
           EXISTS (SELECT 1 FROM hr.holidays h WHERE h.holiday_date = p_day) AS holiday,
           COALESCE((SELECT extract(dow FROM p_day)::int = ANY (s.weekend_dows::int[])
                       FROM hr.attendance_settings s LIMIT 1), extract(dow FROM p_day)::int = 0) AS weekend
  )
  SELECT e.id, e.name,
         (SELECT min(a.recorded_at) FROM hr.attendance a
           WHERE a.employee_id = e.id AND a.type = 'check_in' AND a.recorded_at >= b.d0 AND a.recorded_at < b.d1),
         (SELECT max(a.recorded_at) FROM hr.attendance a
           WHERE a.employee_id = e.id AND a.type = 'check_in' AND a.recorded_at >= b.d0 AND a.recorded_at < b.d1),
         (SELECT max(a.recorded_at) FROM hr.attendance a
           WHERE a.employee_id = e.id AND a.type = 'check_out' AND a.recorded_at >= b.d0 AND a.recorded_at < b.d1),
         EXISTS (SELECT 1 FROM hr.leave_requests l
                  WHERE l.employee_id = e.id AND l.status IN ('pending', 'approved')
                    AND p_day BETWEEN l.start_date AND l.end_date),
         b.holiday OR (b.weekend AND NOT p.works_sunday)
    FROM public.employees e
    JOIN hr.employee_profile p ON p.employee_id = e.id AND p.attendance_required
    CROSS JOIN b
   WHERE e.is_active
$$;

-- Who gets the list of people not punched in: the people named in the setting, or,
-- when nobody is named, everyone whose Hub role is "hr". Only people who can open chat.
CREATE OR REPLACE FUNCTION chat._hr_people()
RETURNS uuid[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH named AS (
    SELECT (x.value #>> '{}')::uuid AS id
      FROM jsonb_array_elements(COALESCE(chat._setting('reminders', '{}'::jsonb) -> 'hr_people', '[]'::jsonb)) x
     WHERE (x.value #>> '{}') ~ '^[0-9a-f-]{36}$'
  )
  SELECT COALESCE(array_agg(e.id), '{}'::uuid[])
    FROM public.employees e
   WHERE e.is_active AND chat._allowed(e.id)
     AND CASE WHEN EXISTS (SELECT 1 FROM named) THEN e.id IN (SELECT id FROM named) ELSE e.role = 'hr' END
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- The job (every 5 minutes)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._reminders_tick(p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cfg     jsonb := chat._setting('reminders', '{}'::jsonb);
  v_local timestamp := p_now AT TIME ZONE 'Asia/Kolkata';
  v_day   date := v_local::date;
  v_win   int := COALESCE(NULLIF(cfg->>'window_minutes', '')::int, 45);
  v_url   text := chat._setting('attendance_url', 'null'::jsonb) #>> '{}';
  v_slot  text;
  r       record;
  v_list  text;
  v_count int;
  v_leave int;
  v_hr    uuid;
  n_in int := 0; n_out int := 0; n_hr int := 0; n_loc int := 0;
BEGIN
  IF chat._setting('reminders_enabled', 'false'::jsonb) <> 'true'::jsonb
     OR chat._setting('mode', '"on"'::jsonb) #>> '{}' <> 'on' THEN
    RETURN jsonb_build_object('skipped', 'switched off');
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtext('chat.reminders')) THEN
    RETURN jsonb_build_object('skipped', 'already running');
  END IF;

  -- 1. "You have not punched in" (once at each time in the list)
  FOR v_slot IN SELECT x FROM jsonb_array_elements_text(COALESCE(cfg->'punch_in', '[]'::jsonb)) x LOOP
    IF chat._in_window(v_local, v_slot, v_win) THEN
      FOR r IN SELECT d.* FROM chat._attendance_day(v_day) d
                WHERE d.first_in IS NULL AND NOT d.on_leave AND NOT d.day_off AND chat._allowed(d.employee_id) LOOP
        n_in := n_in + chat._remind(r.employee_id, 'punch_in', v_day, v_slot,
          E'You have not marked attendance today. Please punch in now.\n'
          || E'आपने आज हाज़िरी नहीं लगाई है। कृपया अभी लगाएँ।\n\n'
          || 'If you are on leave today, apply for the leave on the same page.',
          v_url, 'Mark attendance', 'Attendance');
      END LOOP;
    END IF;
  END LOOP;

  -- 2. The list for HR
  IF chat._in_window(v_local, cfg->>'hr_list', v_win) THEN
    SELECT count(*), string_agg('• ' || d.name, E'\n' ORDER BY d.name)
      INTO v_count, v_list
      FROM chat._attendance_day(v_day) d
     WHERE d.first_in IS NULL AND NOT d.on_leave AND NOT d.day_off;
    SELECT count(*) INTO v_leave FROM chat._attendance_day(v_day) d WHERE d.on_leave AND NOT d.day_off;
    IF v_count > 0 THEN
      FOREACH v_hr IN ARRAY chat._hr_people() LOOP
        n_hr := n_hr + chat._remind(v_hr, 'hr_list', v_day, cfg->>'hr_list',
          left('Not punched in by ' || (cfg->>'hr_list') || ' today: ' || v_count || E'\n' || v_list
               || E'\n\nOn leave today: ' || v_leave, 3900),
          NULL, NULL, 'Attendance');
      END LOOP;
    END IF;
  END IF;

  -- 3. "You have not checked out"
  IF chat._in_window(v_local, cfg->>'punch_out', v_win) THEN
    FOR r IN SELECT d.* FROM chat._attendance_day(v_day) d
              WHERE d.last_in IS NOT NULL AND (d.last_out IS NULL OR d.last_out < d.last_in)
                AND chat._allowed(d.employee_id) LOOP
      n_out := n_out + chat._remind(r.employee_id, 'punch_out', v_day, cfg->>'punch_out',
        E'You punched in today but have not checked out. Please check out before you leave.\n'
        || 'आपने आज चेक-आउट नहीं किया है। जाने से पहले चेक-आउट करें।',
        v_url, 'Check out', 'Attendance');
    END LOOP;
  END IF;

  -- 4. A punch in the last hour that was saved without a location
  IF COALESCE(cfg->'no_location', 'true'::jsonb) = 'true'::jsonb THEN
    FOR r IN SELECT a.id, a.employee_id, a.type, a.recorded_at
               FROM hr.attendance a
               JOIN public.employees e ON e.id = a.employee_id AND e.is_active
              WHERE a.recorded_at > p_now - interval '60 minutes' AND a.recorded_at <= p_now
                AND a.site_match = 'no_gps' AND chat._allowed(a.employee_id) LOOP
      n_loc := n_loc + chat._remind(r.employee_id, 'no_location', v_day, r.id::text,
        'Your ' || CASE WHEN r.type = 'check_out' THEN 'check-out' ELSE 'punch-in' END || ' at '
        || to_char(r.recorded_at AT TIME ZONE 'Asia/Kolkata', 'HH12:MI am')
        || E' was saved without a location. Turn on location on your phone and allow it for the attendance page before your next punch.\n'
        || 'आपकी हाज़िरी बिना लोकेशन के दर्ज हुई है। अगली बार फ़ोन की लोकेशन चालू रखें।',
        NULL, NULL, 'Attendance');
    END LOOP;
  END IF;

  RETURN jsonb_build_object('punch_in', n_in, 'hr_list', n_hr, 'punch_out', n_out, 'no_location', n_loc);
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat reminders tick failed: %', SQLERRM;
  RETURN jsonb_build_object('error', SQLERRM);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- For the superadmin screen
-- ─────────────────────────────────────────────────────────────────────────────
-- The settings, who would be reminded today, and what has gone out today.
CREATE OR REPLACE FUNCTION chat.admin_reminders()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me  uuid := chat._require_superadmin();
  v_day date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  RETURN jsonb_build_object(
    'enabled', chat._setting('reminders_enabled', 'false'::jsonb),
    'config', chat._setting('reminders', '{}'::jsonb),
    'attendance_url', chat._setting('attendance_url', 'null'::jsonb),
    'hr_people', to_jsonb(chat._hr_people()),
    'today', (SELECT jsonb_build_object(
                'day', v_day,
                'day_off', COALESCE(bool_and(d.day_off), false),
                'expected', count(*) FILTER (WHERE NOT d.day_off),
                'punched_in', count(*) FILTER (WHERE d.first_in IS NOT NULL),
                'on_leave', count(*) FILTER (WHERE d.on_leave AND NOT d.day_off),
                'not_out', count(*) FILTER (WHERE d.last_in IS NOT NULL AND (d.last_out IS NULL OR d.last_out < d.last_in)),
                'missing', COALESCE(jsonb_agg(jsonb_build_object('id', d.employee_id, 'name', d.name,
                                                                'in_chat', chat._allowed(d.employee_id)) ORDER BY d.name)
                                    FILTER (WHERE d.first_in IS NULL AND NOT d.on_leave AND NOT d.day_off), '[]'::jsonb))
                FROM chat._attendance_day(v_day) d),
    'sent_today', COALESCE((SELECT jsonb_object_agg(x.kind, x.n)
                              FROM (SELECT l.kind, count(*) AS n FROM chat.reminder_log l
                                     WHERE l.day = v_day GROUP BY l.kind) x), '{}'::jsonb));
END $$;

-- Sends one sample of a reminder to the superadmin who asks, so they can see how it looks.
CREATE OR REPLACE FUNCTION chat.reminder_test(p_kind text DEFAULT 'punch_in')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me  uuid := chat._require_superadmin();
  v_url text := chat._setting('attendance_url', 'null'::jsonb) #>> '{}';
BEGIN
  PERFORM chat._require_writable();
  IF p_kind = 'punch_out' THEN
    RETURN chat._bot_post(v_me, NULL,
      E'(Test) You punched in today but have not checked out. Please check out before you leave.\n'
      || 'आपने आज चेक-आउट नहीं किया है। जाने से पहले चेक-आउट करें।', v_url, 'Check out', 'Attendance', NULL);
  END IF;
  RETURN chat._bot_post(v_me, NULL,
    E'(Test) You have not marked attendance today. Please punch in now.\n'
    || 'आपने आज हाज़िरी नहीं लगाई है। कृपया अभी लगाएँ।', v_url, 'Mark attendance', 'Attendance', NULL);
END $$;

-- The reminder settings are checked before they are saved, so a wrong time can
-- never stop the job. (chat.set_setting stays the one door for every setting.)
CREATE OR REPLACE FUNCTION chat._check_setting(p_key text, p_value jsonb)
RETURNS void LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
DECLARE x text;
BEGIN
  IF p_key = 'reminders' THEN
    IF jsonb_typeof(p_value) <> 'object' OR jsonb_typeof(COALESCE(p_value->'punch_in', '[]'::jsonb)) <> 'array' THEN
      RAISE EXCEPTION 'chat: the reminder settings are not valid' USING ERRCODE = '22023';
    END IF;
    FOR x IN SELECT v FROM jsonb_array_elements_text(COALESCE(p_value->'punch_in', '[]'::jsonb)) v
             UNION ALL SELECT p_value->>'hr_list' WHERE p_value ? 'hr_list' AND p_value->>'hr_list' IS NOT NULL
             UNION ALL SELECT p_value->>'punch_out' WHERE p_value ? 'punch_out' AND p_value->>'punch_out' IS NOT NULL LOOP
      IF x !~ '^([01]?\d|2[0-3]):[0-5]\d$' THEN
        RAISE EXCEPTION 'chat: write each time like 10:00 or 19:30' USING ERRCODE = '22023';
      END IF;
    END LOOP;
    IF jsonb_array_length(COALESCE(p_value->'punch_in', '[]'::jsonb)) > 6 THEN
      RAISE EXCEPTION 'chat: at most 6 punch-in reminders a day' USING ERRCODE = '22023';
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
  PERFORM chat._check_setting(p_key, p_value);
  INSERT INTO chat.settings (key, value, updated_by) VALUES (p_key, p_value, v_me)
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = v_me, updated_at = now();
  -- The person changing the lock must still be inside it afterwards.
  IF p_key IN ('access', 'pilot_employees') AND NOT chat._allowed(v_me) THEN
    RAISE EXCEPTION 'chat: keep yourself on the list, or you would lock yourself out' USING ERRCODE = '22023';
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Job and grants
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-reminders') THEN
    PERFORM cron.unschedule('chat-reminders');
  END IF;
  PERFORM cron.schedule('chat-reminders', '*/5 * * * *', 'SELECT chat._reminders_tick()');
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
