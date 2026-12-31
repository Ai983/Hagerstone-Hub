-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 92: attendance reminders and task follow-ups
-- ═════════════════════════════════════════════════════════════════════════════
-- Runs inside ONE transaction and ends with ROLLBACK: nothing it creates is kept,
-- no realtime event, notification or call leaves the database. Safe on the live server.
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -f chat_92_followup_tests.sql
-- Every check prints "ok: …"; a failure stops with "TEST FAILED".
--
-- The clock is given to the jobs as a parameter, so the tests use days in June
-- 2027 on which nobody has punched in yet (Monday 7 June is day one).

BEGIN;

UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';
UPDATE chat.settings SET value = 'false' WHERE key IN ('reminders_enabled', 'tasks_enabled');
UPDATE chat.settings SET value = 'null' WHERE key = 'tasks_from';
UPDATE chat.settings
   SET value = '{"punch_in": ["10:00", "11:00"], "hr_list": "11:15", "hr_people": [], "punch_out": "19:30", "no_location": true, "window_minutes": 45}'
 WHERE key = 'reminders';
UPDATE chat.settings
   SET value = '{"evening": "18:00", "morning": "09:30", "weekly": "10:00", "weekly_day": 1, "window_minutes": 60, "tell_giver_after_days": 2, "summary_after_days": 4, "approval_after_days": 2}'
 WHERE key = 'task_times';

DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a','b','c','d'];
BEGIN
  -- a superadmin the Hub also lets give and approve tasks
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin' AND e.role IN ('admin', 'founder')
   ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  -- ordinary members who must mark attendance and do not work on Sunday
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
             JOIN hr.employee_profile p ON p.employee_id = e.id AND p.attendance_required AND NOT p.works_sunday
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
              AND (SELECT count(*) FROM public.employees x WHERE x.auth_user_id = e.auth_user_id) = 1
              AND NOT (chat._setting('auto_groups_exclude', '[]'::jsonb) ? e.id::text)
            ORDER BY e.created_at LIMIT 4 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 4 OR current_setting('t.sa', true) IS NULL THEN
    RAISE EXCEPTION 'TEST SETUP: need a superadmin and four members who mark attendance';
  END IF;
  IF EXISTS (SELECT 1 FROM hr.attendance WHERE recorded_at >= '2027-06-01' AND recorded_at < '2027-07-01')
     OR EXISTS (SELECT 1 FROM hr.holidays WHERE holiday_date BETWEEN '2027-06-01' AND '2027-06-30')
     OR EXISTS (SELECT 1 FROM hr.leave_requests WHERE end_date >= '2027-06-01' AND start_date <= '2027-06-30') THEN
    RAISE EXCEPTION 'TEST SETUP: June 2027 is no longer empty, move the test days';
  END IF;
END $$;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims',
            json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;
CREATE FUNCTION pg_temp.root() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('role', 'postgres', true);
END $$;
CREATE FUNCTION pg_temp.expect(ok boolean, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'TEST FAILED: %', what; END IF;
  RAISE NOTICE 'ok: %', what;
END $$;
CREATE FUNCTION pg_temp.refused(q text, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE q;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'ok: %', what;
    RETURN;
  END;
  RAISE EXCEPTION 'TEST FAILED: % (it was allowed)', what;
END $$;
CREATE FUNCTION pg_temp.id(who text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || who)::uuid $$;
CREATE FUNCTION pg_temp.uid(who text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || who || '_uid')::uuid $$;
CREATE FUNCTION pg_temp.v(k text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || k)::uuid $$;
CREATE FUNCTION pg_temp.keep(k text, val uuid) RETURNS void LANGUAGE sql AS $$ SELECT set_config('t.' || k, val::text, false); $$;
-- India clock time → a moment
CREATE FUNCTION pg_temp.at(t text) RETURNS timestamptz LANGUAGE sql AS $$ SELECT t::timestamp AT TIME ZONE 'Asia/Kolkata' $$;
-- how many reminders of this kind this person has had (on one day, or ever)
CREATE FUNCTION pg_temp.sent(k text, who text, d date DEFAULT NULL) RETURNS int LANGUAGE sql AS $$
  SELECT count(*)::int FROM chat.reminder_log l
   WHERE l.kind = k AND l.employee_id = pg_temp.id(who) AND (d IS NULL OR l.day = d)
$$;
-- the text of the newest bot message this person got
CREATE FUNCTION pg_temp.last_alert(who text) RETURNS chat.messages LANGUAGE sql AS $$
  SELECT m.* FROM chat.messages m
    JOIN chat.conversations c ON c.id = m.conversation_id AND c.origin = 'bot' AND c.origin_key = pg_temp.id(who)::text
   ORDER BY m.seq DESC LIMIT 1
$$;
-- the text of one reminder that was sent
CREATE FUNCTION pg_temp.alert(k text, who text, d date) RETURNS text LANGUAGE sql AS $$
  SELECT m.body FROM chat.reminder_log l JOIN chat.messages m ON m.id = l.message_id
   WHERE l.kind = k AND l.employee_id = pg_temp.id(who) AND l.day = d ORDER BY l.id DESC LIMIT 1
$$;
CREATE FUNCTION pg_temp.punch(who text, kind text, t text, match text DEFAULT 'ok') RETURNS void LANGUAGE sql AS $$
  INSERT INTO hr.attendance (employee_id, type, recorded_at, source, site_match)
  VALUES (pg_temp.id(who), kind, pg_temp.at(t), 'portal', match)
$$;
CREATE FUNCTION pg_temp.task(title text, to_who text, due date, due_at time DEFAULT NULL) RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.del_tasks (title, role_group, assigned_to, assigned_by, task_date, due_time)
  VALUES (title, 'ai', pg_temp.uid(to_who), pg_temp.uid('sa'), due, due_at)
  RETURNING id
$$;

-- ═══ A. Attendance reminders ════════════════════════════════════════════════════════════════

-- 1. Off means off ---------------------------------------------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  j := chat._reminders_tick(pg_temp.at('2027-06-07 10:05'));
  PERFORM pg_temp.expect(j ? 'skipped' AND (SELECT count(*) FROM chat.reminder_log WHERE day = '2027-06-07') = 0,
                         'nothing is sent while reminders are switched off');
END $$;
UPDATE chat.settings SET value = 'true' WHERE key = 'reminders_enabled';

-- 2. Not punched in --------------------------------------------------------------------------
DO $$
DECLARE j jsonb; msg chat.messages;
BEGIN
  PERFORM pg_temp.punch('b', 'check_in', '2027-06-07 09:10');
  INSERT INTO hr.leave_requests (employee_id, leave_type, start_date, end_date, total_days, status, source)
  VALUES (pg_temp.id('c'), 'casual', '2027-06-07', '2027-06-07', 1, 'pending', 'portal');

  j := chat._reminders_tick(pg_temp.at('2027-06-07 09:55'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a') = 0, 'no reminder before 10:00');

  j := chat._reminders_tick(pg_temp.at('2027-06-07 10:05'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a') = 1, 'a person who has not punched in is reminded at 10:00');
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'b') = 0, 'a person who has punched in is not reminded');
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'c') = 0, 'a person with a leave applied for today is not reminded');
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'sa') = 0, 'a login that does not mark attendance is not reminded');
  msg := pg_temp.last_alert('a');
  PERFORM pg_temp.expect(msg.bot_name = 'Attendance' AND msg.body LIKE 'You have not marked attendance today%'
                         AND msg.meta #>> '{action,url}' LIKE 'https://%attend%' AND msg.meta #>> '{action,label}' = 'Mark attendance',
                         'the reminder arrives in the person''s Hagerstone Bot chat with a button to the attendance page');

  j := chat._reminders_tick(pg_temp.at('2027-06-07 10:10'));
  j := chat._reminders_tick(pg_temp.at('2027-06-07 10:40'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a') = 1, 'the same reminder is never sent twice');

  j := chat._reminders_tick(pg_temp.at('2027-06-07 10:50'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'd') = 1 AND (j->>'punch_in')::int = 0, 'after the sending time has passed nothing more goes out');

  j := chat._reminders_tick(pg_temp.at('2027-06-07 11:00'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a') = 2, 'a second reminder goes at 11:00');
  PERFORM pg_temp.punch('d', 'check_in', '2027-06-07 10:45');
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.reminder_log WHERE kind = 'punch_in' AND employee_id = pg_temp.id('d') AND slot = '11:00') = 1,
                         '(d was still missing at 11:00)');
END $$;

-- 3. The list for HR -------------------------------------------------------------------------
DO $$
DECLARE j jsonb; msg chat.messages;
BEGIN
  UPDATE chat.settings SET value = jsonb_set(value, '{hr_people}', jsonb_build_array(pg_temp.id('sa'))) WHERE key = 'reminders';
  j := chat._reminders_tick(pg_temp.at('2027-06-07 11:16'));
  msg := pg_temp.last_alert('sa');
  PERFORM pg_temp.expect(pg_temp.sent('hr_list', 'sa') = 1 AND msg.body LIKE 'Not punched in by 11:15 today:%'
                         AND msg.body LIKE '%' || (SELECT name FROM public.employees WHERE id = pg_temp.id('a')) || '%'
                         AND msg.body NOT LIKE '%• ' || (SELECT name FROM public.employees WHERE id = pg_temp.id('b')) || E'\n%'
                         AND msg.body LIKE '%On leave today: 1',
                         'HR gets the list of people still not punched in, with the number on leave');
  j := chat._reminders_tick(pg_temp.at('2027-06-07 11:20'));
  PERFORM pg_temp.expect(pg_temp.sent('hr_list', 'sa') = 1, 'the list goes once');
END $$;

-- 4. Not checked out, and a punch without location --------------------------------------------
DO $$
DECLARE j jsonb; msg chat.messages;
BEGIN
  PERFORM pg_temp.punch('d', 'check_out', '2027-06-07 18:30');
  PERFORM pg_temp.punch('a', 'check_in', '2027-06-07 19:20', 'no_gps');
  j := chat._reminders_tick(pg_temp.at('2027-06-07 19:35'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_out', 'b') = 1, 'a person who punched in and did not check out is reminded at 7:30 pm');
  PERFORM pg_temp.expect(pg_temp.sent('punch_out', 'd') = 0, 'a person who checked out is not reminded');
  PERFORM pg_temp.expect(pg_temp.sent('punch_out', 'c') = 0, 'a person who never punched in gets no check-out reminder');
  PERFORM pg_temp.expect(pg_temp.sent('no_location', 'a') = 1, 'a punch saved without location gets a notice');
  j := chat._reminders_tick(pg_temp.at('2027-06-07 19:40'));
  PERFORM pg_temp.expect(pg_temp.sent('no_location', 'a') = 1 AND pg_temp.sent('punch_out', 'b') = 1, 'neither is repeated');
END $$;

-- 5. Sunday and holidays ---------------------------------------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  j := chat._reminders_tick(pg_temp.at('2027-06-13 10:05'));          -- a Sunday
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a', '2027-06-13') = 0, 'no punch-in reminder on the weekly off');
  INSERT INTO hr.holidays (holiday_date, name) VALUES ('2027-06-08', 'Test holiday');
  j := chat._reminders_tick(pg_temp.at('2027-06-08 10:05'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a', '2027-06-08') = 0, 'no punch-in reminder on a company holiday');
  j := chat._reminders_tick(pg_temp.at('2027-06-09 10:05'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a', '2027-06-09') = 1 AND pg_temp.sent('punch_in', 'c', '2027-06-09') = 1,
                         'the next working day everyone not punched in is reminded again');
END $$;

-- 6. Only people who can open chat, and the settings door -------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  UPDATE chat.settings SET value = '"pilot"' WHERE key = 'access';
  UPDATE chat.settings SET value = jsonb_build_array(pg_temp.id('sa'), pg_temp.id('a')) WHERE key = 'pilot_employees';
  j := chat._reminders_tick(pg_temp.at('2027-06-10 10:05'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a', '2027-06-10') = 1 AND pg_temp.sent('punch_in', 'b', '2027-06-10') = 0,
                         'while chat is open to a few people only, only they are reminded');
  UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';

  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused('SELECT chat.admin_reminders()', 'a member cannot open the reminder screen');
  PERFORM pg_temp.refused('SELECT chat._reminders_tick()', 'a member cannot run the reminder job');
  PERFORM pg_temp.refused('SELECT chat._attendance_day(current_date)', 'a member cannot read the attendance list');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('reminders_enabled', 'false')$q$, 'a member cannot switch reminders');
  PERFORM pg_temp.act('sa');
  j := chat.admin_reminders();
  PERFORM pg_temp.expect(j->'enabled' = 'true'::jsonb AND (j #>> '{today,expected}')::int >= 0 AND jsonb_typeof(j #> '{today,missing}') = 'array',
                         'a superadmin sees the switch, the times and who is missing today');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('reminders', '{"punch_in": ["25:00"]}')$q$, 'a wrong time is refused');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('reminders_enabled', '"yes"')$q$, 'the switch takes on or off only');
  PERFORM chat.set_setting('reminders', '{"punch_in": ["09:45"], "hr_list": "11:00", "punch_out": "20:00", "no_location": false, "window_minutes": 30}');
  j := chat.reminder_test('punch_in');
  PERFORM pg_temp.expect(j->>'bot' = 'Attendance' AND j->>'body' LIKE '(Test)%', 'a superadmin can send themselves a sample');
  PERFORM pg_temp.root();
  j := chat._reminders_tick(pg_temp.at('2027-06-11 09:50'));
  PERFORM pg_temp.expect(pg_temp.sent('punch_in', 'a', '2027-06-11') = 1, 'a changed time is used from the next run');
END $$;

-- ═══ B. Tasks ════════════════════════════════════════════════════════════════════════════════
SELECT pg_temp.root();
SELECT pg_temp.act('sa');
SELECT pg_temp.keep('g', chat.create_group('Test task group', ARRAY[pg_temp.id('a'), pg_temp.id('b')]));

-- 7. A task made from a message, follow-ups off ------------------------------------------------
DO $$
DECLARE j jsonb; v_msg uuid := gen_random_uuid(); v_task uuid;
BEGIN
  PERFORM pg_temp.act('sa');
  PERFORM chat.send_message(v_msg, pg_temp.v('g'), 'text', 'Send the revised BOQ to the client', NULL, NULL, false);
  PERFORM pg_temp.root();
  v_task := pg_temp.task('Send the revised BOQ to the client', 'a', '2027-06-15', '16:30');
  PERFORM pg_temp.keep('t1', v_task);
  PERFORM pg_temp.keep('m1', v_msg);
  PERFORM pg_temp.act('sa');
  j := chat.link_task(v_msg, v_task);
  PERFORM pg_temp.expect(j #>> '{meta,task,id}' = v_task::text AND j #>> '{meta,task,to}' = pg_temp.id('a')::text,
                         'the message carries the task card');
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect((SELECT status = 'assigned' AND message_id = v_msg AND conversation_id = pg_temp.v('g') FROM chat.tasks WHERE task_id = v_task),
                         'the chat starts following the task');
  PERFORM pg_temp.expect(pg_temp.sent('task_new', 'a') = 0, 'with follow-ups off the person gets no notice');
END $$;

-- 8. Who sees what ----------------------------------------------------------------------------
DO $$
DECLARE j jsonb;
BEGIN
  PERFORM pg_temp.act('a');
  j := chat.my_tasks();
  PERFORM pg_temp.expect((SELECT count(*) FROM jsonb_array_elements(j->'tasks') x
                           WHERE x->>'id' = pg_temp.v('t1')::text AND x->>'to' = pg_temp.id('a')::text
                             AND x->>'by' = pg_temp.id('sa')::text AND x->>'due_time' = '16:30' AND x ? 'proof') = 1
                         AND j->'can_give' = 'false'::jsonb,
                         'the person sees the task in My tasks');
  PERFORM pg_temp.act('b');
  j := chat.my_tasks();
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j->'tasks') x WHERE x->>'id' = pg_temp.v('t1')::text),
                         'someone else does not have it in My tasks');
  j := chat.task_cards(ARRAY[pg_temp.v('t1')]);
  PERFORM pg_temp.expect(jsonb_array_length(j) = 1 AND j->0->>'status' = 'assigned' AND NOT (j->0 ? 'proof'),
                         'a member of the group sees the card (status and due date, no proof)');
  PERFORM pg_temp.refused(format('SELECT chat.task_touch(%L)', pg_temp.v('t1')), 'a person who is not part of the task cannot act on it');
  PERFORM pg_temp.act('d');
  j := chat.task_cards(ARRAY[pg_temp.v('t1')]);
  PERFORM pg_temp.expect(jsonb_array_length(j) = 0, 'a person outside the group does not see the card');
  j := chat.my_tasks(true);
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j->'tasks') x WHERE x->>'id' = pg_temp.v('t1')::text),
                         'asking for everyone''s tasks gives a member only their own');
  PERFORM pg_temp.refused('SELECT chat.admin_tasks()', 'a member cannot open the task settings');
  -- a task made in the Hub before follow-ups began stays out of the chat list
  PERFORM pg_temp.root();
  PERFORM pg_temp.keep('t0', pg_temp.task('An old Hub task', 'd', '2027-06-15'));
  PERFORM pg_temp.act('d');
  j := chat.my_tasks();
  PERFORM pg_temp.expect(jsonb_array_length(j->'tasks') = (SELECT count(*) FROM jsonb_array_elements(j->'tasks') x WHERE x->>'id' <> pg_temp.v('t0')::text)
                         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j->'tasks') x WHERE x->>'id' = pg_temp.v('t0')::text),
                         'a Hub task from before follow-ups began is not in the chat list');
  PERFORM pg_temp.root();
  UPDATE public.del_tasks SET is_archived = true WHERE id = pg_temp.v('t0');   -- out of the way of the checks below
  PERFORM pg_temp.act('sa');
  j := chat.my_tasks(true);
  PERFORM pg_temp.expect(EXISTS (SELECT 1 FROM jsonb_array_elements(j->'tasks') x WHERE x->>'id' = pg_temp.v('t1')::text)
                         AND j->'can_give' = 'true'::jsonb AND j->'approve_all' = 'true'::jsonb,
                         'a superadmin sees every task');
  PERFORM pg_temp.refused(format('SELECT chat.link_task(%L, %L)', pg_temp.v('m1'), gen_random_uuid()), 'a task that does not exist cannot be put on a message');
END $$;

-- 9. Follow-ups on: new task, reminders, late, the giver ----------------------------------------
DO $$
DECLARE j jsonb; v_msg uuid := gen_random_uuid(); v_t2 uuid; v_t3 uuid; msg chat.messages;
BEGIN
  PERFORM pg_temp.root();
  UPDATE chat.settings SET value = 'true' WHERE key = 'tasks_enabled';
  j := chat._tasks_tick(pg_temp.at('2027-06-14 12:00'));
  PERFORM pg_temp.expect(chat._setting('tasks_from', 'null') = '"2027-06-14"'::jsonb, 'the first run notes the day follow-ups began');
  UPDATE chat.settings SET value = to_jsonb((now() AT TIME ZONE 'Asia/Kolkata')::date::text) WHERE key = 'tasks_from';

  -- a task made from a message
  PERFORM pg_temp.act('sa');
  PERFORM chat.send_message(v_msg, pg_temp.v('g'), 'text', 'Get three quotes for the DG set', NULL, NULL, false);
  PERFORM pg_temp.root();
  v_t2 := pg_temp.task('Get three quotes for the DG set', 'b', '2027-06-15');
  PERFORM pg_temp.keep('t2', v_t2);
  PERFORM pg_temp.act('sa');
  PERFORM chat.link_task(v_msg, v_t2);
  PERFORM pg_temp.root();
  msg := pg_temp.last_alert('b');
  PERFORM pg_temp.expect(pg_temp.sent('task_new', 'b') = 1 AND msg.bot_name = 'Tasks' AND msg.body LIKE 'New task from %Get three quotes%Due: 15 Jun%'
                         AND msg.meta #>> '{action,url}' = 'https://hub.hagerstone.com/chat?tasks=' || v_t2,
                         'the person is told about a new task, with the due date and a button');

  -- a task made from the chat's "New task" screen (no message): the app calls task_touch
  PERFORM pg_temp.keep('t4', pg_temp.task('Call the lift vendor', 'c', '2027-07-20'));
  PERFORM pg_temp.act('sa');
  j := chat.task_touch(pg_temp.v('t4'));
  PERFORM chat.task_touch(pg_temp.v('t4'));
  PERFORM pg_temp.root();
  PERFORM pg_temp.expect(pg_temp.sent('task_new', 'c') = 1 AND j->>'status' = 'assigned'
                         AND EXISTS (SELECT 1 FROM chat.tasks WHERE task_id = pg_temp.v('t4')),
                         'a task made from the chat task screen is followed and the person is told once');

  -- a task made in the Hub's own task screen is picked up by the job
  v_t3 := pg_temp.task('Update the site register', 'd', '2027-06-15');
  PERFORM pg_temp.keep('t3', v_t3);
  j := chat._tasks_tick(pg_temp.at('2027-06-14 12:05'));
  PERFORM pg_temp.expect(pg_temp.sent('task_new', 'd') = 1 AND EXISTS (SELECT 1 FROM chat.tasks WHERE task_id = v_t3 AND message_id IS NULL),
                         'a task made in the Hub task screen is followed too');
  j := chat._tasks_tick(pg_temp.at('2027-06-14 12:06'));
  PERFORM pg_temp.expect(pg_temp.sent('task_new', 'd') = 1 AND pg_temp.sent('task_new', 'b') = 1, 'the new-task notice goes once');
  PERFORM pg_temp.expect(pg_temp.sent('task_new', 'a') = 0, 'a task from before follow-ups began gets no late "new task" notice');

  -- the evening before
  j := chat._tasks_tick(pg_temp.at('2027-06-14 18:05'));
  msg := pg_temp.last_alert('a');
  PERFORM pg_temp.expect(pg_temp.sent('task_eve', 'a', '2027-06-14') = 1 AND msg.body LIKE E'Due tomorrow:\n• Send the revised BOQ to the client (by 4:30 pm)',
                         'the evening before: "due tomorrow"');
  -- the due morning, and the due time
  j := chat._tasks_tick(pg_temp.at('2027-06-15 09:35'));
  msg := pg_temp.last_alert('a');
  PERFORM pg_temp.expect(pg_temp.sent('task_morning', 'a', '2027-06-15') = 1 AND msg.body LIKE E'Due today:\n• Send the revised BOQ%',
                         'the due morning: "due today"');
  j := chat._tasks_tick(pg_temp.at('2027-06-15 16:31'));
  PERFORM pg_temp.expect(pg_temp.sent('task_time', 'a', '2027-06-15') = 1 AND pg_temp.sent('task_time', 'b', '2027-06-15') = 0,
                         'at the due time, for a task that has one');
  -- late
  j := chat._tasks_tick(pg_temp.at('2027-06-16 09:35'));
  msg := pg_temp.last_alert('a');
  PERFORM pg_temp.expect(pg_temp.sent('task_morning', 'a', '2027-06-16') = 1 AND msg.body LIKE E'Late, please finish and attach the proof:\n• Send the revised BOQ to the client (1 day late)',
                         'every morning while it is late');
  PERFORM pg_temp.expect(pg_temp.sent('task_late_giver', 'sa') = 0, 'the giver is not told on the first late day');
  j := chat._tasks_tick(pg_temp.at('2027-06-17 09:35'));
  PERFORM pg_temp.expect(pg_temp.sent('task_late_giver', 'sa') = 3, 'after 2 late days the giver is told (once per task)');
  j := chat._tasks_tick(pg_temp.at('2027-06-18 09:35'));
  PERFORM pg_temp.expect(pg_temp.sent('task_late_giver', 'sa') = 3 AND pg_temp.sent('task_summary', 'sa') = 0, 'and not again the next day');
  j := chat._tasks_tick(pg_temp.at('2027-06-19 09:35'));
  msg := pg_temp.last_alert('sa');
  PERFORM pg_temp.expect(pg_temp.sent('task_summary', 'sa', '2027-06-19') = 1 AND msg.body LIKE 'Tasks 4 or more days late: 3%',
                         'after 4 late days the task is in the superadmin list');
  j := chat._tasks_tick(pg_temp.at('2027-06-20 09:35'));            -- a Sunday
  PERFORM pg_temp.expect(pg_temp.sent('task_morning', 'a', '2027-06-20') = 0, 'no task reminders on the weekly off');
END $$;

-- 10. Done with proof, approve, send back --------------------------------------------------------
DO $$
DECLARE j jsonb; msg chat.messages;
BEGIN
  -- "a" finishes t1 (the Hub function del-submit-task does exactly this to the tables)
  PERFORM pg_temp.root();
  UPDATE public.del_tasks SET status = 'submitted', submitted_at = now(), updated_at = now() WHERE id = pg_temp.v('t1');
  INSERT INTO public.del_submissions (task_id, submitted_by, input_type, raw_text, attachments)
  VALUES (pg_temp.v('t1'), pg_temp.uid('a'), 'text', 'Sent by email at 3 pm',
          '[{"url": "https://example.com/proof.jpg", "type": "image/jpeg", "name": "proof.jpg", "size": 1200}]');
  PERFORM pg_temp.act('a');
  j := chat.task_touch(pg_temp.v('t1'));
  PERFORM pg_temp.root();
  msg := pg_temp.last_alert('sa');
  PERFORM pg_temp.expect(pg_temp.sent('task_done', 'sa') = 1 AND msg.body LIKE '% says this task is done:%Send the revised BOQ%'
                         AND msg.meta #>> '{action,label}' = 'Check the proof',
                         'the giver is told at once that the task is done');
  PERFORM pg_temp.act('sa');
  j := chat.my_tasks();
  PERFORM pg_temp.expect((SELECT x #>> '{proof,text}' = 'Sent by email at 3 pm' AND x #>> '{proof,files,0,name}' = 'proof.jpg' AND x->>'status' = 'submitted'
                            FROM jsonb_array_elements(j->'tasks') x WHERE x->>'id' = pg_temp.v('t1')::text),
                         'the giver sees the proof');
  PERFORM pg_temp.root();
  UPDATE public.del_tasks SET status = 'under_review' WHERE id = pg_temp.v('t1');
  j := chat._tasks_tick(pg_temp.at('2027-06-21 12:00'));
  PERFORM pg_temp.expect(pg_temp.sent('task_done', 'sa') = 1, 'the Hub moving it to "under review" is not told a second time');

  -- approved
  UPDATE public.del_tasks SET status = 'completed', verified_at = now() WHERE id = pg_temp.v('t1');
  j := chat._tasks_tick(pg_temp.at('2027-06-21 12:01'));
  msg := pg_temp.last_alert('a');
  PERFORM pg_temp.expect(pg_temp.sent('task_approved', 'a') = 1 AND msg.body LIKE 'Approved%Send the revised BOQ%',
                         'the person is told when the task is approved');
  j := chat._tasks_tick(pg_temp.at('2027-06-22 09:35'));
  PERFORM pg_temp.expect(pg_temp.sent('task_morning', 'a', '2027-06-22') = 0, 'a finished task is not reminded any more');

  -- sent back
  UPDATE public.del_tasks SET status = 'submitted', submitted_at = now() WHERE id = pg_temp.v('t2');
  j := chat._tasks_tick(pg_temp.at('2027-06-22 12:00'));
  UPDATE public.del_tasks SET status = 'in_progress', reject_reason = 'Only two quotes attached', verified_at = now() WHERE id = pg_temp.v('t2');
  j := chat._tasks_tick(pg_temp.at('2027-06-22 12:01'));
  msg := pg_temp.last_alert('b');
  PERFORM pg_temp.expect(pg_temp.sent('task_back', 'b') = 1 AND msg.body LIKE 'Sent back, please do it again:%Reason: Only two quotes attached',
                         'the person is told when the task is sent back, with the reason');
  j := chat._tasks_tick(pg_temp.at('2027-06-23 09:35'));
  PERFORM pg_temp.expect(pg_temp.sent('task_morning', 'b', '2027-06-23') = 1, 'and it is reminded again as an open task');
END $$;

-- 11. Approvals that wait ---------------------------------------------------------------------
DO $$
DECLARE j jsonb; msg chat.messages;
BEGIN
  PERFORM pg_temp.root();
  UPDATE public.del_tasks SET status = 'submitted', submitted_at = pg_temp.at('2027-06-23 12:00') WHERE id = pg_temp.v('t3');
  j := chat._tasks_tick(pg_temp.at('2027-06-24 09:35'));
  PERFORM pg_temp.expect(pg_temp.sent('task_approve', 'sa') = 0, 'no approval reminder in the first 2 days');
  j := chat._tasks_tick(pg_temp.at('2027-06-26 09:35'));
  PERFORM pg_temp.expect(pg_temp.sent('task_approve', 'sa', '2027-06-26') = 1
                         AND pg_temp.alert('task_approve', 'sa', '2027-06-26') LIKE 'Finished tasks waiting for your Approve or Send back:%Update the site register%waiting 3 days',
                         'after 2 days the giver is reminded to approve');
  j := chat._tasks_tick(pg_temp.at('2027-06-28 10:05'));            -- a Monday
  msg := pg_temp.last_alert('sa');
  PERFORM pg_temp.expect(pg_temp.sent('task_weekly', 'sa', '2027-06-28') = 1 AND msg.body LIKE 'Weekly list. Finished tasks still waiting for approval: 1%',
                         'once a week superadmins get the list of approvals still waiting');
  j := chat._tasks_tick(pg_temp.at('2027-06-29 10:05'));
  PERFORM pg_temp.expect(pg_temp.sent('task_weekly', 'sa', '2027-06-29') = 0, 'only on that one day of the week');

  -- cancelled
  UPDATE public.del_tasks SET status = 'cancelled', reject_reason = 'Not needed' WHERE id = pg_temp.v('t3');
  j := chat._tasks_tick(pg_temp.at('2027-06-29 12:00'));
  PERFORM pg_temp.expect(pg_temp.sent('task_cancelled', 'd') = 1, 'the person is told when a task is cancelled');

  -- switched off again: cards stay right, nobody is messaged
  UPDATE chat.settings SET value = 'false' WHERE key = 'tasks_enabled';
  UPDATE public.del_tasks SET status = 'submitted', submitted_at = now() WHERE id = pg_temp.v('t2');
  j := chat._tasks_tick(pg_temp.at('2027-06-30 09:35'));
  PERFORM pg_temp.expect((SELECT status = 'submitted' FROM chat.tasks WHERE task_id = pg_temp.v('t2'))
                         AND pg_temp.sent('task_done', 'sa') = 3 AND j->>'follow_ups' = 'off',
                         'with follow-ups off the card still follows the task, and nobody is messaged');
  PERFORM pg_temp.act('sa');
  j := chat.admin_tasks();
  PERFORM pg_temp.expect(j->'enabled' = 'false'::jsonb AND (j->>'followed')::int >= 3 AND (j->>'waiting')::int >= 1,
                         'a superadmin sees the task numbers');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('task_times', '{"morning": "9.30"}')$q$, 'a wrong task time is refused');
END $$;

SELECT pg_temp.root();
ROLLBACK;
