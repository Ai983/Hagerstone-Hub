-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat · 17 · The AI reads group chats and notes follow-ups
--
-- When switched on, the server function `chat-ai` reads the NEW messages of each
-- group a few minutes after the talking stops, and notes:
--     task         someone was asked to do something
--     promise      someone said they will do something
--     task_update  news about a task that is already followed (done, delayed, stuck)
--     question     a question to a person; becomes "unanswered" if that person
--                  writes nothing in the group for a day
-- It also keeps a few lines per group: what was decided, what is pending.
--
-- SILENT MODE: nothing is sent to staff. The notes are shown only to the people
-- named in `ai_reader.show_to` (superadmins), who mark each one right or wrong.
-- That is how we learn whether the AI is good enough before staff see anything.
--
--   * OFF by default (`ai_reader_enabled`).
--   * Groups only. Private chats, bot chats and the AI chat are never read.
--   * Only messages written after it is switched on are read.
--   * Shares the monthly spending limit of chat_16_ai.sql.
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO chat.settings (key, value) VALUES
  ('ai_reader_enabled', 'false'),
  ('ai_reader', jsonb_build_object(
     'model', 'claude-haiku-5-5',
     'quiet_minutes', 3,
     'digest_at', '18:30',
     -- the silent test is shown to the AI Team login
     'show_to', COALESCE((SELECT jsonb_agg(e.id) FROM public.employees e
                           WHERE lower(e.email) = 'admin@hagerstone.com' AND e.is_active), '[]'::jsonb)))
ON CONFLICT (key) DO NOTHING;

-- chat_16 made this table; make its grants explicit like the other chat tables
REVOKE ALL ON chat.ai_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.ai_log TO service_role;

CREATE TABLE IF NOT EXISTS chat.ai_reads (
  conversation_id uuid PRIMARY KEY REFERENCES chat.conversations(id) ON DELETE CASCADE,
  last_seq    bigint NOT NULL DEFAULT 0,     -- read up to here
  claimed_seq bigint,                        -- being read now, up to here
  claimed_at  timestamptz,
  fails       int NOT NULL DEFAULT 0,
  memory      text,                          -- a few lines the AI keeps about this group
  memory_at   timestamptz,
  read_at     timestamptz
);
ALTER TABLE chat.ai_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.ai_reads FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.ai_reads TO service_role;

CREATE TABLE IF NOT EXISTS chat.ai_suggestions (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  message_id      uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('task', 'promise', 'task_update', 'question', 'unanswered')),
  by_employee     uuid,          -- who asked, promised or reported
  for_employee    uuid,          -- who should act or answer
  summary         text NOT NULL,
  due             date,
  task_id         uuid,          -- task_update: which task
  new_state       text CHECK (new_state IS NULL OR new_state IN ('done', 'delayed', 'stuck')),
  confidence      numeric(3,2),
  -- 'waiting' = a question still inside its one day; not shown yet
  status          text NOT NULL DEFAULT 'new' CHECK (status IN ('waiting', 'new', 'right', 'wrong')),
  marked_by       uuid,
  marked_at       timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, kind)
);
CREATE INDEX IF NOT EXISTS ai_suggestions_status_idx ON chat.ai_suggestions (status, id DESC);
ALTER TABLE chat.ai_suggestions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chat.ai_suggestions FROM PUBLIC, anon, authenticated;
GRANT ALL ON chat.ai_suggestions TO service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- Settings and who sees the notes
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._ai_reader_cfg()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT '{"model": "claude-haiku-5-5", "quiet_minutes": 3, "digest_at": "18:30", "show_to": [], "only_groups": []}'::jsonb
         || COALESCE(chat._setting('ai_reader', '{}'::jsonb), '{}'::jsonb)
$$;

CREATE OR REPLACE FUNCTION chat._ai_reader_on()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._setting('ai_reader_enabled', 'false'::jsonb) = 'true'::jsonb
     AND chat._setting('mode', '"on"'::jsonb) #>> '{}' = 'on'
$$;

-- A superadmin who is on the silent-test list.
CREATE OR REPLACE FUNCTION chat._ai_reviewer(p_emp uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_emp IS NOT NULL AND chat._allowed(p_emp) AND chat._role_of(p_emp) = 'superadmin'
     AND (chat._ai_reader_cfg() -> 'show_to') ? p_emp::text
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Reading
-- ─────────────────────────────────────────────────────────────────────────────
-- A group the reader may read. `ai_reader.only_groups` narrows it to chosen groups
-- (empty = every group), so the silent test can start with a few.
CREATE OR REPLACE FUNCTION chat._ai_readable(c chat.conversations)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT c.type = 'group' AND c.origin <> 'bot'
     AND (jsonb_array_length(chat._ai_reader_cfg() -> 'only_groups') = 0
          OR (chat._ai_reader_cfg() -> 'only_groups') ? c.id::text)
$$;

-- The server function asks for work. Each job is one group with its new messages.
CREATE OR REPLACE FUNCTION chat._ai_reader_claim(p_limit int DEFAULT 4)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cfg   jsonb := chat._ai_reader_cfg();
  v_quiet interval := make_interval(mins => COALESCE((cfg->>'quiet_minutes')::int, 3));
  v_local timestamp := now() AT TIME ZONE 'Asia/Kolkata';
  r     record;
  v_to  bigint;
  v_log bigint;
  v_msgs jsonb;
  jobs  jsonb := '[]'::jsonb;
BEGIN
  IF NOT chat._ai_reader_on()
     OR chat._ai_spent() >= COALESCE((chat._ai_cfg()->>'monthly_limit_usd')::numeric, 50) THEN
    RETURN jobs;
  END IF;

  FOR r IN
    SELECT c.id, c.title, c.origin, c.last_seq AS conv_seq, a.last_seq, a.memory
      FROM chat.ai_reads a
      JOIN chat.conversations c ON c.id = a.conversation_id
     WHERE chat._ai_readable(c) AND c.last_seq > a.last_seq
       AND (c.last_message_at < now() - v_quiet OR c.last_seq - a.last_seq >= 40)
       AND (a.claimed_at IS NULL OR a.claimed_at < now() - interval '10 minutes')
     ORDER BY c.last_message_at
     LIMIT least(greatest(COALESCE(p_limit, 4), 1), 10)
       FOR UPDATE OF a SKIP LOCKED
  LOOP
    v_to := least(r.conv_seq, r.last_seq + 80);

    SELECT jsonb_agg(jsonb_build_object(
             'seq', m.seq,
             'at', to_char(m.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI'),
             'from', m.sender_id,
             'name', chat._name_of(m.sender_id),
             'reply_to_seq', (SELECT x.seq FROM chat.messages x WHERE x.id = m.reply_to_id),
             'text', left(COALESCE(m.body, ''), 1500)
                     || CASE m.kind WHEN 'image' THEN ' [photo]' WHEN 'video' THEN ' [video]' WHEN 'audio' THEN ' [voice note]'
                                    WHEN 'file' THEN ' [file]' WHEN 'poll' THEN ' [poll]' ELSE '' END,
             'has_task', (m.meta ? 'task')) ORDER BY m.seq)
      INTO v_msgs
      FROM chat.messages m
     WHERE m.conversation_id = r.id AND m.seq > r.last_seq AND m.seq <= v_to
       AND m.sender_id IS NOT NULL AND m.deleted_at IS NULL AND m.kind NOT IN ('system', 'call');

    IF v_msgs IS NULL THEN
      -- only system lines, bot posts or deleted messages: nothing to read
      UPDATE chat.ai_reads SET last_seq = v_to, claimed_at = NULL, claimed_seq = NULL, read_at = now() WHERE conversation_id = r.id;
      CONTINUE;
    END IF;

    INSERT INTO chat.ai_log (job, conversation_id, model, question)
    VALUES ('reader', r.id, cfg->>'model', left(r.title, 200))
    RETURNING id INTO v_log;
    UPDATE chat.ai_reads SET claimed_seq = v_to, claimed_at = now() WHERE conversation_id = r.id;

    jobs := jobs || jsonb_build_object(
      'log_id', v_log,
      'conversation_id', r.id,
      'upto', v_to,
      'model', cfg->>'model',
      'today', jsonb_build_object('date', v_local::date, 'weekday', btrim(to_char(v_local, 'Day'))),
      'group', jsonb_build_object('title', r.title,
                 'kind', CASE r.origin WHEN 'auto_company' THEN 'whole company' WHEN 'auto_team' THEN 'team'
                                       WHEN 'auto_project' THEN 'project site' ELSE 'made by a person' END),
      'memory', COALESCE(r.memory, ''),
      'members', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'role', e.role) ORDER BY e.name)
                             FROM chat.members mb JOIN public.employees e ON e.id = mb.employee_id AND e.is_active
                            WHERE mb.conversation_id = r.id AND mb.left_at IS NULL), '[]'::jsonb),
      -- a little of what came before, for sense only; already read
      'earlier', COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.seq)
                             FROM (SELECT m.seq, chat._name_of(m.sender_id) AS name, left(COALESCE(m.body, ''), 400) AS text
                                     FROM chat.messages m
                                    WHERE m.conversation_id = r.id AND m.seq <= r.last_seq AND m.sender_id IS NOT NULL
                                      AND m.deleted_at IS NULL AND m.kind NOT IN ('system', 'call') AND m.body IS NOT NULL
                                    ORDER BY m.seq DESC LIMIT 8) x), '[]'::jsonb),
      'messages', v_msgs,
      -- tasks of this group that are still open
      'tasks', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                                  'task_id', t.task_id, 'title', left(d.title, 200), 'status', d.status, 'due', d.task_date,
                                  'for', chat._emp_of(d.assigned_to), 'for_name', chat._name_of(chat._emp_of(d.assigned_to))))
                           FROM chat.tasks t JOIN public.del_tasks d ON d.id = t.task_id
                          WHERE t.conversation_id = r.id AND NOT d.is_archived
                            AND d.status IN ('assigned', 'in_progress', 'submitted', 'under_review')), '[]'::jsonb));
  END LOOP;
  RETURN jobs;
END $$;

-- The server function hands back what it found in one group.
CREATE OR REPLACE FUNCTION chat._ai_reader_finish(
  p_log bigint, p_conversation uuid, p_upto bigint, p_memory text, p_findings jsonb,
  p_usage jsonb DEFAULT '{}'::jsonb, p_error text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  a     chat.ai_reads;
  f     jsonb;
  m     chat.messages;
  v_kind text;
  v_by  uuid;
  v_for uuid;
  v_task uuid;
  v_due date;
  v_sum text;
  v_conf numeric;
  n     int := 0;
BEGIN
  SELECT * INTO a FROM chat.ai_reads WHERE conversation_id = p_conversation FOR UPDATE;
  IF NOT FOUND OR a.claimed_seq IS DISTINCT FROM p_upto THEN
    UPDATE chat.ai_log SET status = 'failed', finished_at = now(), error = 'this read was no longer expected'
     WHERE id = p_log AND status = 'running';
    RETURN jsonb_build_object('saved', 0, 'stale', true);
  END IF;

  IF p_error IS NOT NULL THEN
    -- try again in 10 minutes; after three failures move on, so one bad batch cannot cost money for ever
    UPDATE chat.ai_reads
       SET fails = CASE WHEN fails >= 2 THEN 0 ELSE fails + 1 END,
           last_seq = CASE WHEN fails >= 2 THEN p_upto ELSE last_seq END,
           claimed_at = CASE WHEN fails >= 2 THEN NULL ELSE claimed_at END,
           claimed_seq = CASE WHEN fails >= 2 THEN NULL ELSE claimed_seq END
     WHERE conversation_id = p_conversation;
    UPDATE chat.ai_log SET status = 'failed', finished_at = now(), error = left(p_error, 2000),
           cost_usd = COALESCE((p_usage->>'cost_usd')::numeric, 0)
     WHERE id = p_log AND status = 'running';
    RETURN jsonb_build_object('saved', 0, 'failed', true);
  END IF;

  FOR f IN SELECT * FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_findings) = 'array' THEN p_findings ELSE '[]'::jsonb END) LOOP
    v_kind := f->>'kind';
    v_sum  := NULLIF(btrim(left(COALESCE(f->>'summary', ''), 300)), '');
    v_conf := CASE WHEN (f->>'confidence') ~ '^[01](\.\d+)?$' THEN least((f->>'confidence')::numeric, 1) END;
    CONTINUE WHEN v_kind NOT IN ('task', 'promise', 'task_update', 'question') OR v_sum IS NULL
               OR COALESCE(v_conf, 0) < 0.6 OR (f->>'seq') !~ '^\d+$';
    -- the message must be one of those just read, written by a person
    SELECT * INTO m FROM chat.messages x
     WHERE x.conversation_id = p_conversation AND x.seq = (f->>'seq')::bigint
       AND x.seq > a.last_seq AND x.seq <= p_upto AND x.sender_id IS NOT NULL AND x.deleted_at IS NULL;
    CONTINUE WHEN NOT FOUND;
    -- people must be in this group; a wrong id is dropped, not trusted
    v_by := NULL; v_for := NULL; v_task := NULL; v_due := NULL;
    IF (f->>'by') ~ '^[0-9a-f-]{36}$' THEN
      SELECT mb.employee_id INTO v_by FROM chat.members mb WHERE mb.conversation_id = p_conversation AND mb.employee_id = (f->>'by')::uuid;
    END IF;
    IF (f->>'for') ~ '^[0-9a-f-]{36}$' THEN
      SELECT mb.employee_id INTO v_for FROM chat.members mb WHERE mb.conversation_id = p_conversation AND mb.employee_id = (f->>'for')::uuid;
    END IF;
    IF (f->>'due') ~ '^\d{4}-\d{2}-\d{2}$' THEN
      BEGIN v_due := (f->>'due')::date; EXCEPTION WHEN OTHERS THEN v_due := NULL; END;
    END IF;
    IF v_kind = 'task_update' THEN
      IF (f->>'task_id') ~ '^[0-9a-f-]{36}$' THEN
        SELECT t.task_id INTO v_task FROM chat.tasks t WHERE t.task_id = (f->>'task_id')::uuid AND t.conversation_id = p_conversation;
      END IF;
      CONTINUE WHEN v_task IS NULL OR COALESCE(f->>'new_state', '') NOT IN ('done', 'delayed', 'stuck');
    END IF;
    -- a message that already became a task needs no "make this a task?"
    CONTINUE WHEN v_kind = 'task' AND (m.meta ? 'task' OR EXISTS (SELECT 1 FROM chat.tasks t WHERE t.message_id = m.id));
    CONTINUE WHEN v_kind IN ('task', 'question') AND v_for IS NULL;

    INSERT INTO chat.ai_suggestions (conversation_id, message_id, kind, by_employee, for_employee, summary, due,
                                     task_id, new_state, confidence, status)
    VALUES (p_conversation, m.id, v_kind, COALESCE(v_by, m.sender_id), v_for, v_sum, v_due, v_task,
            CASE WHEN v_kind = 'task_update' THEN f->>'new_state' END, v_conf,
            CASE WHEN v_kind = 'question' THEN 'waiting' ELSE 'new' END)
    ON CONFLICT (message_id, kind) DO NOTHING;
    IF FOUND THEN n := n + 1; END IF;
  END LOOP;

  UPDATE chat.ai_reads
     SET last_seq = p_upto, claimed_at = NULL, claimed_seq = NULL, fails = 0, read_at = now(),
         memory = COALESCE(NULLIF(btrim(left(p_memory, 1200)), ''), memory),
         memory_at = CASE WHEN NULLIF(btrim(COALESCE(p_memory, '')), '') IS NOT NULL THEN now() ELSE memory_at END
   WHERE conversation_id = p_conversation;
  UPDATE chat.ai_log SET status = 'done', finished_at = now(),
         model = COALESCE(p_usage->>'model', model),
         input_tokens = COALESCE((p_usage->>'input_tokens')::int, 0),
         output_tokens = COALESCE((p_usage->>'output_tokens')::int, 0),
         cache_read_tokens = COALESCE((p_usage->>'cache_read_tokens')::int, 0),
         cache_write_tokens = COALESCE((p_usage->>'cache_write_tokens')::int, 0),
         cost_usd = COALESCE((p_usage->>'cost_usd')::numeric, 0),
         ms = (p_usage->>'ms')::int, steps = (p_usage->>'steps')::int,
         answer = n || ' noted'
   WHERE id = p_log AND status = 'running';
  RETURN jsonb_build_object('saved', n);
END $$;

-- Once a day: the few lines kept about each group that was active today, to the reviewers.
CREATE OR REPLACE FUNCTION chat._ai_reader_digest(p_now timestamptz DEFAULT now())
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cfg   jsonb := chat._ai_reader_cfg();
  v_local timestamp := p_now AT TIME ZONE 'Asia/Kolkata';
  v_day date := v_local::date;
  v_at  text := cfg->>'digest_at';
  v_text text;
  v_new int;
  p     record;
  n     int := 0;
BEGIN
  IF v_at IS NULL OR v_at !~ '^([01]?\d|2[0-3]):[0-5]\d$'
     OR v_local::time < v_at::time OR v_local::time >= v_at::time + interval '45 minutes'
     OR EXISTS (SELECT 1 FROM chat.ai_log l WHERE l.job = 'summary' AND l.question = v_day::text) THEN
    RETURN 0;
  END IF;
  INSERT INTO chat.ai_log (job, status, finished_at, question) VALUES ('summary', 'done', now(), v_day::text);

  SELECT string_agg('• ' || c.title || E'\n' || a.memory, E'\n\n' ORDER BY c.title)
    INTO v_text
    FROM chat.ai_reads a JOIN chat.conversations c ON c.id = a.conversation_id
   WHERE a.memory IS NOT NULL AND (a.memory_at AT TIME ZONE 'Asia/Kolkata')::date = v_day;
  IF v_text IS NULL THEN RETURN 0; END IF;
  SELECT count(*) INTO v_new FROM chat.ai_suggestions s
   WHERE s.status = 'new' AND (s.created_at AT TIME ZONE 'Asia/Kolkata')::date = v_day;
  v_text := 'Groups today (written by the AI from the group chats; silent test)' || E'\n\n' || left(v_text, 3400)
            || CASE WHEN v_new > 0 THEN E'\n\n' || v_new || ' follow-up notes are waiting for your check in Chat admin, Hagerstone AI.' ELSE '' END;

  FOR p IN SELECT e.id FROM public.employees e WHERE e.is_active AND chat._ai_reviewer(e.id) LOOP
    BEGIN
      PERFORM chat._bot_post(p.id, NULL, v_text, NULL, NULL, 'Hagerstone AI');
      n := n + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'chat: AI digest to % failed: %', p.id, SQLERRM;
    END;
  END LOOP;
  RETURN n;
END $$;

-- Every minute (from the chat-ai job): is there a group to read?
CREATE OR REPLACE FUNCTION chat._ai_reader_tick(p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cfg   jsonb := chat._ai_reader_cfg();
  v_quiet interval := make_interval(mins => COALESCE((cfg->>'quiet_minutes')::int, 3));
  v_due boolean;
  v_unanswered int;
  v_digest int;
BEGIN
  IF NOT chat._ai_reader_on() THEN RETURN jsonb_build_object('skipped', 'switched off'); END IF;

  -- A group is read from the moment the reader first sees it: old history is not read.
  -- A group made in the last 15 minutes is read from its first message.
  INSERT INTO chat.ai_reads (conversation_id, last_seq)
  SELECT c.id, CASE WHEN c.created_at > p_now - interval '15 minutes' THEN 0 ELSE c.last_seq END
    FROM chat.conversations c
   WHERE chat._ai_readable(c)
  ON CONFLICT (conversation_id) DO NOTHING;

  -- A question becomes "unanswered" when the person asked wrote nothing in the group for a day.
  DELETE FROM chat.ai_suggestions s
   WHERE s.kind = 'question' AND s.status = 'waiting'
     AND EXISTS (SELECT 1 FROM chat.messages q JOIN chat.messages r
                   ON r.conversation_id = q.conversation_id AND r.seq > q.seq AND r.sender_id = s.for_employee
                  WHERE q.id = s.message_id);
  UPDATE chat.ai_suggestions s SET kind = 'unanswered', status = 'new'
   WHERE s.kind = 'question' AND s.status = 'waiting' AND s.created_at < p_now - interval '24 hours'
     AND NOT EXISTS (SELECT 1 FROM chat.ai_suggestions x WHERE x.message_id = s.message_id AND x.kind = 'unanswered');
  GET DIAGNOSTICS v_unanswered = ROW_COUNT;

  v_due := chat._ai_spent() < COALESCE((chat._ai_cfg()->>'monthly_limit_usd')::numeric, 50)
    AND EXISTS (SELECT 1 FROM chat.ai_reads a JOIN chat.conversations c ON c.id = a.conversation_id
                 WHERE chat._ai_readable(c) AND c.last_seq > a.last_seq
                   AND (c.last_message_at < p_now - v_quiet OR c.last_seq - a.last_seq >= 40)
                   AND (a.claimed_at IS NULL OR a.claimed_at < p_now - interval '10 minutes'));
  IF v_due THEN PERFORM chat._call_function('chat-ai', jsonb_build_object('job', 'reader')); END IF;

  v_digest := chat._ai_reader_digest(p_now);
  RETURN jsonb_build_object('called', v_due, 'unanswered', v_unanswered, 'digest', v_digest);
END $$;

-- The one job of chat_16 now also looks after the reader.
CREATE OR REPLACE FUNCTION chat._ai_tick()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; n int := 0; v_reader jsonb;
BEGIN
  FOR r IN SELECT l.id FROM chat.ai_log l
            WHERE l.status = 'running' AND l.job = 'agent' AND l.started_at < now() - interval '5 minutes'
            ORDER BY l.id LIMIT 20 LOOP
    PERFORM chat._ai_finish(r.id, false, NULL, NULL, '{}'::jsonb, '[]'::jsonb, 'no answer within 5 minutes');
    n := n + 1;
  END LOOP;
  UPDATE chat.ai_log SET status = 'failed', finished_at = now(), error = 'no result within 15 minutes'
   WHERE status = 'running' AND job <> 'agent' AND started_at < now() - interval '15 minutes';
  BEGIN
    v_reader := chat._ai_reader_tick();
  EXCEPTION WHEN OTHERS THEN
    v_reader := jsonb_build_object('error', SQLERRM);
  END;
  RETURN jsonb_build_object('closed', n, 'reader', v_reader);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- The review screen
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat.admin_ai_reader()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._require_superadmin();
  cfg  jsonb := chat._ai_reader_cfg();
  v_month timestamptz := date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';
  v_see boolean := chat._ai_reviewer(v_me);
BEGIN
  RETURN jsonb_build_object(
    'enabled', chat._setting('ai_reader_enabled', 'false'::jsonb),
    'config', cfg,
    'reviewer', v_see,
    'show_to', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name) ORDER BY e.name)
                           FROM public.employees e WHERE (cfg->'show_to') ? e.id::text), '[]'::jsonb),
    'groups', (SELECT count(*) FROM chat.conversations c WHERE chat._ai_readable(c)),
    'group_list', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'title', c.title) ORDER BY lower(c.title))
                              FROM chat.conversations c WHERE c.type = 'group' AND c.origin <> 'bot'), '[]'::jsonb),
    'last_read_at', (SELECT max(a.read_at) FROM chat.ai_reads a),
    'month', jsonb_build_object(
      'reads', (SELECT count(*) FROM chat.ai_log l WHERE l.job = 'reader' AND l.started_at >= v_month),
      'spent_usd', (SELECT COALESCE(sum(l.cost_usd), 0) FROM chat.ai_log l WHERE l.job = 'reader' AND l.started_at >= v_month)),
    'counts', (SELECT jsonb_build_object(
                        'new', count(*) FILTER (WHERE s.status = 'new'),
                        'right', count(*) FILTER (WHERE s.status = 'right'),
                        'wrong', count(*) FILTER (WHERE s.status = 'wrong'))
                 FROM chat.ai_suggestions s),
    -- the notes themselves quote group messages: only for the people on the silent-test list
    'notes', CASE WHEN NOT v_see THEN '[]'::jsonb ELSE COALESCE((
      SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id DESC)
        FROM (SELECT s.id, s.kind, s.status, s.created_at AS at, s.summary, s.due, s.new_state, s.confidence,
                     s.conversation_id, c.title AS chat, s.message_id,
                     left(COALESCE(m.body, ''), 400) AS said, m.created_at AS said_at,
                     chat._name_of(m.sender_id) AS said_by,
                     CASE WHEN s.for_employee IS NOT NULL THEN chat._name_of(s.for_employee) END AS for_name,
                     (SELECT left(d.title, 200) FROM public.del_tasks d WHERE d.id = s.task_id) AS task_title
                FROM chat.ai_suggestions s
                JOIN chat.conversations c ON c.id = s.conversation_id
                JOIN chat.messages m ON m.id = s.message_id
               WHERE s.status <> 'waiting'
               ORDER BY (s.status = 'new') DESC, s.id DESC LIMIT 100) x), '[]'::jsonb) END);
END $$;

-- A reviewer says whether a note was right. This is the measure of the silent test.
CREATE OR REPLACE FUNCTION chat.ai_note_mark(p_id bigint, p_status text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._require_superadmin();
BEGIN
  IF NOT chat._ai_reviewer(v_me) THEN
    RAISE EXCEPTION 'chat: these notes are not shown to you' USING ERRCODE = '42501';
  END IF;
  IF p_status NOT IN ('right', 'wrong', 'new') THEN
    RAISE EXCEPTION 'chat: mark it right or wrong' USING ERRCODE = '22023';
  END IF;
  UPDATE chat.ai_suggestions
     SET status = p_status, marked_by = CASE WHEN p_status = 'new' THEN NULL ELSE v_me END,
         marked_at = CASE WHEN p_status = 'new' THEN NULL ELSE now() END
   WHERE id = p_id AND status <> 'waiting';
  IF NOT FOUND THEN RAISE EXCEPTION 'chat: note not found' USING ERRCODE = 'P0002'; END IF;
END $$;

-- Checks for the reader's settings, added to the earlier ones.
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
  ELSIF p_key = 'ai' THEN
    IF jsonb_typeof(p_value) <> 'object'
       OR COALESCE(p_value->>'agent_model', 'claude-opus-5-6') NOT IN ('claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5')
       OR COALESCE(p_value->>'effort', 'high') NOT IN ('low', 'medium', 'high', 'xhigh')
       OR COALESCE(p_value->>'monthly_limit_usd', '50') !~ '^\d{1,5}(\.\d{1,2})?$'
       OR COALESCE(p_value->>'per_hour', '30') !~ '^\d{1,3}$'
       OR COALESCE(p_value->>'max_steps', '14') !~ '^\d{1,2}$'
       OR COALESCE(p_value->>'stt_model', 'x') !~ '^[a-z0-9._-]{1,60}$'
       OR jsonb_typeof(COALESCE(p_value->'people', '[]'::jsonb)) <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_value->'people', '[]'::jsonb)) p
                   WHERE jsonb_typeof(p.value) <> 'string' OR (p.value #>> '{}') !~ '^[0-9a-f-]{36}$') THEN
      RAISE EXCEPTION 'chat: the AI settings are not valid' USING ERRCODE = '22023';
    END IF;
  ELSIF p_key = 'ai_reader' THEN
    IF jsonb_typeof(p_value) <> 'object'
       OR COALESCE(p_value->>'model', 'claude-haiku-5-5') NOT IN ('claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6')
       OR COALESCE(p_value->>'quiet_minutes', '3') !~ '^\d{1,2}$'
       OR COALESCE(p_value->>'digest_at', '18:30') !~ '^([01]?\d|2[0-3]):[0-5]\d$'
       OR jsonb_typeof(COALESCE(p_value->'show_to', '[]'::jsonb)) <> 'array'
       OR jsonb_typeof(COALESCE(p_value->'only_groups', '[]'::jsonb)) <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_value->'show_to', '[]'::jsonb) || COALESCE(p_value->'only_groups', '[]'::jsonb)) p
                   WHERE jsonb_typeof(p.value) <> 'string' OR (p.value #>> '{}') !~ '^[0-9a-f-]{36}$') THEN
      RAISE EXCEPTION 'chat: the AI reading settings are not valid' USING ERRCODE = '22023';
    END IF;
  ELSIF p_key IN ('reminders_enabled', 'tasks_enabled', 'ai_enabled', 'ai_reader_enabled') THEN
    IF jsonb_typeof(p_value) <> 'boolean' THEN
      RAISE EXCEPTION 'chat: this switch is on or off' USING ERRCODE = '22023';
    END IF;
  END IF;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Grants
-- ─────────────────────────────────────────────────────────────────────────────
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
