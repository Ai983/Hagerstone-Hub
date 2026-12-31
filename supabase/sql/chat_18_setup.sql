-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 18: "phone setup first" (install + notifications, chat locked)
-- ═════════════════════════════════════════════════════════════════════════════
-- A third value for the setting `access`:
--   "pilot"     only the people in pilot_employees have chat; nobody else sees anything
--   "setup"     the same people have chat; EVERYONE else gets one page: put the app on
--               the phone, turn on notifications, send a test. No chats, no messages,
--               no location.
--   "everyone"  all active staff have chat
-- chat._allowed() needs no change: for it, anything but "everyone" means "the list only",
-- so in "setup" every chat function, file and live channel still refuses a locked person.
--
-- What a locked person may do in "setup" (and nothing more):
--   chat.setup_info(), chat.setup_report(), and the four notification functions of
--   chat_07_push.sql (register, unregister, my devices, test), which ask chat._setup_me().
-- chat_07_push.sql also refuses to queue a message notification for a locked person: the
-- company groups already contain all staff, and their phones must stay silent until chat opens.
--
-- Apply after chat_17, together with chat_07_push.sql:
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -1 -f chat_18_setup.sql -f chat_07_push.sql
-- Tests: chat_95_setup_tests.sql
-- ═════════════════════════════════════════════════════════════════════════════

-- How far each person's devices are. One row per browser or installed app.
CREATE TABLE IF NOT EXISTS chat.device_setup (
  employee_id  uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  device       text NOT NULL,                 -- a random name the browser made up for itself
  platform     text NOT NULL CHECK (platform IN ('ios', 'android', 'desktop')),
  brand        text,
  installed    boolean NOT NULL DEFAULT false, -- was opened from the home screen at least once
  permission   text NOT NULL DEFAULT 'default',
  subscribed   boolean NOT NULL DEFAULT false, -- registered for notifications
  test_result  text CHECK (test_result IN ('yes', 'no')), -- "did the test arrive?"
  problem      text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  seen_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, device)
);
ALTER TABLE chat.device_setup ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.device_setup FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.device_setup TO service_role;

-- May this person use the setup page? Everyone who has chat, and in "setup" all active staff.
CREATE OR REPLACE FUNCTION chat._setup_allowed(p_emp uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_emp IS NOT NULL AND (chat._allowed(p_emp) OR chat._setting('access', '"pilot"'::jsonb) #>> '{}' = 'setup')
$$;

-- The signed-in person for the setup page, also when chat itself is locked for them.
CREATE OR REPLACE FUNCTION chat._setup_me()
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v uuid;
BEGIN
  SELECT e.id INTO v FROM public.employees e
   WHERE e.auth_user_id = (SELECT auth.uid()) AND e.is_active AND chat._setup_allowed(e.id)
   ORDER BY e.created_at LIMIT 1;
  IF v IS NULL THEN
    RAISE EXCEPTION 'chat: chat is not switched on for you yet' USING ERRCODE = '42501';
  END IF;
  RETURN v;
END $$;

-- What the Hub asks once after sign-in. Never raises.
-- setup = "show this person the phone setup page" (only while chat itself is locked for them).
CREATE OR REPLACE FUNCTION chat.access()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'chat', chat.me() IS NOT NULL,
    'location', chat.me() IS NOT NULL AND chat._setting('location_enabled', 'true') <> 'false'::jsonb,
    'setup', chat.me() IS NULL AND EXISTS (
       SELECT 1 FROM public.employees e
        WHERE e.auth_user_id = (SELECT auth.uid()) AND e.is_active AND chat._setup_allowed(e.id)))
$$;

CREATE OR REPLACE FUNCTION chat.setup_info()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._setup_me();
BEGIN
  RETURN jsonb_build_object('employee_id', v_me, 'vapid_public_key', chat._setting('vapid_public_key', 'null'::jsonb));
END $$;

-- The device tells how far it is, so the superadmin sees who still needs help.
CREATE OR REPLACE FUNCTION chat.setup_report(
  p_device text, p_platform text, p_installed boolean, p_permission text, p_subscribed boolean,
  p_brand text DEFAULT NULL, p_test text DEFAULT NULL, p_problem text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._setup_me();
BEGIN
  IF COALESCE(p_device, '') !~ '^[a-z0-9-]{8,40}$' OR COALESCE(p_platform, '') NOT IN ('ios', 'android', 'desktop')
     OR COALESCE(p_test, 'yes') NOT IN ('yes', 'no') THEN
    RAISE EXCEPTION 'chat: the device report is not valid' USING ERRCODE = '22023';
  END IF;
  INSERT INTO chat.device_setup AS d (employee_id, device, platform, brand, installed, permission, subscribed, test_result, problem)
  VALUES (v_me, p_device, p_platform, left(p_brand, 30), COALESCE(p_installed, false), left(COALESCE(p_permission, 'default'), 20),
          COALESCE(p_subscribed, false), p_test, left(p_problem, 300))
  ON CONFLICT (employee_id, device) DO UPDATE
     SET platform = EXCLUDED.platform, brand = COALESCE(EXCLUDED.brand, d.brand),
         -- on Android the browser tab and the app are the same device: once an app, always an app
         installed = d.installed OR EXCLUDED.installed,
         permission = EXCLUDED.permission, subscribed = EXCLUDED.subscribed,
         test_result = COALESCE(EXCLUDED.test_result, d.test_result),
         problem = CASE WHEN EXCLUDED.subscribed THEN NULL ELSE COALESCE(EXCLUDED.problem, d.problem) END,
         seen_at = now();
  DELETE FROM chat.device_setup d
   WHERE d.employee_id = v_me
     AND d.device IN (SELECT x.device FROM chat.device_setup x WHERE x.employee_id = v_me ORDER BY x.seen_at DESC OFFSET 10);
END $$;

-- Superadmin: every active person and how far their phone is.
CREATE OR REPLACE FUNCTION chat.admin_setup()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._require_superadmin(); v_people jsonb;
BEGIN
  SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY lower(p.name)), '[]'::jsonb) INTO v_people FROM (
    SELECT e.id, e.name, e.designation, chat._allowed(e.id) AS in_chat,
           u.last_sign_in_at,
           d.platform, d.brand, COALESCE(d.installed, false) AS installed,
           COALESCE(d.subscribed, false) AND EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = e.id) AS notifications,
           COALESCE(d.blocked, false) AS blocked, d.test_result AS test, d.problem, d.seen_at,
           EXISTS (SELECT 1 FROM chat.device_setup x WHERE x.employee_id = e.id AND x.platform = 'desktop') AS computer
      FROM public.employees e
      LEFT JOIN auth.users u ON u.id = e.auth_user_id
      -- phones only: what counts is the phone in the person's pocket
      LEFT JOIN LATERAL (
        SELECT (array_agg(x.platform ORDER BY x.seen_at DESC))[1] AS platform,
               (array_agg(x.brand ORDER BY x.seen_at DESC) FILTER (WHERE x.brand IS NOT NULL))[1] AS brand,
               bool_or(x.installed) AS installed, bool_or(x.subscribed) AS subscribed,
               bool_or(x.permission = 'denied') AND NOT bool_or(x.subscribed) AS blocked,
               (array_agg(x.test_result ORDER BY x.seen_at DESC) FILTER (WHERE x.test_result IS NOT NULL))[1] AS test_result,
               (array_agg(x.problem ORDER BY x.seen_at DESC) FILTER (WHERE x.problem IS NOT NULL))[1] AS problem,
               max(x.seen_at) AS seen_at
          FROM chat.device_setup x WHERE x.employee_id = e.id AND x.platform <> 'desktop'
         HAVING count(*) > 0) d ON true
     WHERE e.is_active) p;
  RETURN jsonb_build_object('access', chat._setting('access', '"pilot"'::jsonb), 'people', v_people);
END $$;

-- As in chat_14_reminders.sql, with "setup" added to `access`.
CREATE OR REPLACE FUNCTION chat.set_setting(p_key text, p_value jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._require_superadmin();
BEGIN
  IF p_key = 'mode' AND (p_value #>> '{}') NOT IN ('on','read_only','off') THEN
    RAISE EXCEPTION 'chat: mode must be on, read_only or off' USING ERRCODE = '22023';
  END IF;
  IF p_key = 'access' AND (jsonb_typeof(p_value) <> 'string' OR (p_value #>> '{}') NOT IN ('everyone','setup','pilot')) THEN
    RAISE EXCEPTION 'chat: access must be everyone, setup or pilot' USING ERRCODE = '22023';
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
