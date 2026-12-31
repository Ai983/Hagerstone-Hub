-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat · 16 · "Hagerstone AI": ask the company's data in chat
--
-- A person who is allowed gets one private chat called "Hagerstone AI". They type
-- a question or send a voice note; the server function `chat-ai` answers from the
-- live database and posts the answer here.
--
--   * OFF by default (`ai_enabled`). Only superadmins, plus people named in `ai.people`.
--   * The AI can only READ. Every query goes through chat._ai_sql: one SELECT, in a
--     read-only transaction, 10 seconds at most, no system tables, no PINs / tokens /
--     passwords, no chat messages.
--   * Every question is written to chat.ai_log with its cost and the queries it ran.
--   * A monthly spend limit and a per-person hourly limit stop runaway use.
--
-- The AI chat reuses the "bot" kind of chat (origin = 'bot') with the key
-- 'ai:<employee id>', so every place that already treats bot chats specially
-- (no calls, no forwarding into it, not in group lists) covers it too.
-- ═════════════════════════════════════════════════════════════════════════════

INSERT INTO chat.settings (key, value) VALUES
  ('ai_enabled', 'false'),
  ('ai', '{"agent_model": "claude-opus-5-6", "effort": "high", "people": [],
           "monthly_limit_usd": 50, "per_hour": 30, "max_steps": 14,
           "stt_model": "gpt-4o-transcribe"}')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS chat.ai_log (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job                text NOT NULL CHECK (job IN ('agent', 'reader', 'summary')),
  status             text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  message_id         uuid,            -- agent: the question
  conversation_id    uuid,
  employee_id        uuid,
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz,
  model              text,
  input_tokens       int NOT NULL DEFAULT 0,
  output_tokens      int NOT NULL DEFAULT 0,
  cache_read_tokens  int NOT NULL DEFAULT 0,
  cache_write_tokens int NOT NULL DEFAULT 0,
  cost_usd           numeric(10,5) NOT NULL DEFAULT 0,
  ms                 int,
  steps              int,
  voice              boolean NOT NULL DEFAULT false,
  question           text,
  answer             text,
  queries            jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{sql, rows, ms, error}]
  error              text
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_log_message_idx ON chat.ai_log (job, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_log_started_idx ON chat.ai_log (started_at DESC);
CREATE INDEX IF NOT EXISTS ai_log_running_idx ON chat.ai_log (started_at) WHERE status = 'running';
ALTER TABLE chat.ai_log ENABLE ROW LEVEL SECURITY;

-- ─────────────────────────────────────────────────────────────────────────────
-- Settings and who may use it
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._ai_cfg()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT '{"agent_model": "claude-opus-5-6", "effort": "high", "people": [], "monthly_limit_usd": 50,
           "per_hour": 30, "max_steps": 14, "stt_model": "gpt-4o-transcribe"}'::jsonb
         || COALESCE(chat._setting('ai', '{}'::jsonb), '{}'::jsonb)
$$;

CREATE OR REPLACE FUNCTION chat._ai_on()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._setting('ai_enabled', 'false'::jsonb) = 'true'::jsonb
     AND chat._setting('mode', '"on"'::jsonb) #>> '{}' = 'on'
$$;

-- Superadmins, and anyone a superadmin has named. Always someone who can open chat.
CREATE OR REPLACE FUNCTION chat._ai_person(p_emp uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p_emp IS NOT NULL AND chat._allowed(p_emp)
     AND (chat._role_of(p_emp) = 'superadmin' OR (chat._ai_cfg() -> 'people') ? p_emp::text)
$$;

CREATE OR REPLACE FUNCTION chat._ai_allowed(p_emp uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT chat._ai_on() AND chat._ai_person(p_emp)
$$;

-- Money spent this calendar month (India time), all AI jobs together.
CREATE OR REPLACE FUNCTION chat._ai_spent()
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(sum(l.cost_usd), 0) FROM chat.ai_log l
   WHERE l.started_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')
$$;

-- ─────────────────────────────────────────────────────────────────────────────
-- The AI chat of one person
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._ai_chat(p_employee uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid; v_key text := 'ai:' || p_employee::text;
BEGIN
  SELECT c.id INTO v_id FROM chat.conversations c WHERE c.origin = 'bot' AND c.origin_key = v_key;
  IF v_id IS NULL THEN
    INSERT INTO chat.conversations (type, title, description, origin, origin_key, only_admins_post)
    VALUES ('group', 'Hagerstone AI',
            'Ask about the company''s data. Answers come from a live check of the database.',
            'bot', v_key, false)
    ON CONFLICT (origin, origin_key) WHERE origin <> 'manual' DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      SELECT c.id INTO v_id FROM chat.conversations c WHERE c.origin = 'bot' AND c.origin_key = v_key;
    END IF;
  END IF;
  INSERT INTO chat.members (conversation_id, employee_id, role)
  VALUES (v_id, p_employee, 'member')
  ON CONFLICT (conversation_id, employee_id) DO UPDATE SET left_at = NULL, left_seq = NULL;
  RETURN v_id;
END $$;

-- One message from the AI. p_ai lands in meta.ai (what it heard, how many checks).
CREATE OR REPLACE FUNCTION chat._ai_post(p_conversation uuid, p_text text, p_ai jsonb DEFAULT NULL, p_id uuid DEFAULT NULL)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_text text := NULLIF(btrim(COALESCE(p_text, ''), E' \n\r\t'), '');
  v_id uuid := COALESCE(p_id, gen_random_uuid());
BEGIN
  IF v_text IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM chat.conversations c
                  WHERE c.id = p_conversation AND c.origin = 'bot' AND c.origin_key LIKE 'ai:%') THEN
    RAISE EXCEPTION 'chat: not an AI chat' USING ERRCODE = 'P0002';
  END IF;
  IF EXISTS (SELECT 1 FROM chat.messages m WHERE m.id = v_id) THEN RETURN v_id; END IF;
  IF length(v_text) > 7000 THEN v_text := left(v_text, 7000) || ' …'; END IF;
  PERFORM chat._insert_message(v_id, p_conversation, NULL, 'text', v_text, NULL, NULL, false, NULL, false,
                               jsonb_build_object('ai', COALESCE(p_ai, '{}'::jsonb)), 'Hagerstone AI', now());
  RETURN v_id;
END $$;

-- For the browser: is the AI there for me, and which chat is it.
CREATE OR REPLACE FUNCTION chat.ai_status()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me();
BEGIN
  IF v_me IS NULL THEN RETURN jsonb_build_object('allowed', false, 'conversation_id', NULL); END IF;
  RETURN jsonb_build_object(
    'allowed', chat._ai_allowed(v_me),
    'conversation_id', (SELECT c.id FROM chat.conversations c
                         WHERE c.origin = 'bot' AND c.origin_key = 'ai:' || v_me::text));
END $$;

-- Open (and on the first time, create) my AI chat.
CREATE OR REPLACE FUNCTION chat.ai_open()
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_me uuid := chat._me(); v_conv uuid; v_new boolean;
BEGIN
  IF v_me IS NULL OR NOT chat._ai_allowed(v_me) THEN
    RAISE EXCEPTION 'chat: Hagerstone AI is not switched on for you' USING ERRCODE = '42501';
  END IF;
  PERFORM chat._require_writable();
  v_new := NOT EXISTS (SELECT 1 FROM chat.conversations c WHERE c.origin = 'bot' AND c.origin_key = 'ai:' || v_me::text);
  v_conv := chat._ai_chat(v_me);
  IF v_new THEN
    PERFORM chat._ai_post(v_conv,
      E'Hello. Ask me about the company''s data: attendance, tasks, purchase orders, expenses, projects, people.\n\n'
      || E'Type your question or send a voice note. I check the live database for every answer and tell you what I counted. '
      || E'I can only read; I cannot change anything.',
      jsonb_build_object('welcome', true));
  END IF;
  RETURN v_conv;
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- A question arrives
-- ─────────────────────────────────────────────────────────────────────────────
-- A person can never write the marks the AI puts on its own messages.
CREATE OR REPLACE FUNCTION chat._ai_clean_meta()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.meta := COALESCE(NEW.meta, '{}'::jsonb) - 'ai' - 'heard' - 'suggest';
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS ai_clean_meta ON chat.messages;
CREATE TRIGGER ai_clean_meta BEFORE INSERT ON chat.messages
  FOR EACH ROW WHEN (NEW.sender_id IS NOT NULL AND (NEW.meta ? 'ai' OR NEW.meta ? 'heard' OR NEW.meta ? 'suggest'))
  EXECUTE FUNCTION chat._ai_clean_meta();

-- Runs when the sender's transaction commits, so the question (and its voice file
-- row) is fully saved before the server function is called. Never blocks sending.
CREATE OR REPLACE FUNCTION chat._ai_on_message()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM chat.conversations c
                  WHERE c.id = NEW.conversation_id AND c.origin = 'bot' AND c.origin_key = 'ai:' || NEW.sender_id::text) THEN
    RETURN NULL;
  END IF;
  IF NOT chat._ai_allowed(NEW.sender_id) THEN
    PERFORM chat._ai_post(NEW.conversation_id, 'Hagerstone AI is switched off right now.', jsonb_build_object('note', 'off'));
  ELSIF NEW.kind NOT IN ('text', 'audio') THEN
    PERFORM chat._ai_post(NEW.conversation_id, 'I can read typed questions and voice notes only.', jsonb_build_object('note', 'kind'));
  ELSE
    PERFORM chat._call_function('chat-ai', jsonb_build_object('job', 'agent', 'message_id', NEW.id));
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'chat: AI trigger failed: %', SQLERRM;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS ai_on_message ON chat.messages;
CREATE CONSTRAINT TRIGGER ai_on_message AFTER INSERT ON chat.messages
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.sender_id IS NOT NULL)
  EXECUTE FUNCTION chat._ai_on_message();

-- The server function calls this first. It claims the question (so it is answered
-- once), checks the limits, and hands back everything needed to answer.
CREATE OR REPLACE FUNCTION chat._ai_context(p_message uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  m     chat.messages;
  cfg   jsonb := chat._ai_cfg();
  v_log bigint;
  v_spent numeric;
  v_hour int;
  v_why text;
  v_local timestamp := now() AT TIME ZONE 'Asia/Kolkata';
BEGIN
  SELECT * INTO m FROM chat.messages WHERE id = p_message;
  IF NOT FOUND OR m.sender_id IS NULL OR m.deleted_at IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM chat.conversations c
                     WHERE c.id = m.conversation_id AND c.origin = 'bot' AND c.origin_key = 'ai:' || m.sender_id::text) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not a question');
  END IF;

  INSERT INTO chat.ai_log (job, message_id, conversation_id, employee_id, model, question, voice)
  VALUES ('agent', m.id, m.conversation_id, m.sender_id, cfg->>'agent_model', left(m.body, 2000), m.kind = 'audio')
  ON CONFLICT (job, message_id) WHERE message_id IS NOT NULL DO NOTHING
  RETURNING id INTO v_log;
  IF v_log IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'already taken'); END IF;

  v_spent := chat._ai_spent();
  SELECT count(*) INTO v_hour FROM chat.ai_log l
   WHERE l.job = 'agent' AND l.employee_id = m.sender_id AND l.started_at > now() - interval '1 hour' AND l.id <> v_log;

  v_why := CASE
    WHEN NOT chat._ai_allowed(m.sender_id) THEN 'Hagerstone AI is switched off right now.'
    WHEN v_spent >= COALESCE((cfg->>'monthly_limit_usd')::numeric, 50)
      THEN 'The AI has reached this month''s spending limit, so I cannot answer now. A superadmin can raise the limit in Chat admin.'
    WHEN v_hour >= COALESCE((cfg->>'per_hour')::int, 30)
      THEN 'That is a lot of questions in one hour. Please try again a little later.'
  END;
  IF v_why IS NOT NULL THEN
    UPDATE chat.ai_log SET status = 'failed', finished_at = now(), error = 'refused: ' || v_why WHERE id = v_log;
    PERFORM chat._ai_post(m.conversation_id, v_why, jsonb_build_object('note', 'refused'));
    RETURN jsonb_build_object('ok', false, 'reason', v_why);
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'log_id', v_log,
    'message_id', m.id,
    'conversation_id', m.conversation_id,
    'kind', m.kind,
    'text', m.body,
    'audio', (SELECT jsonb_build_object('path', a.storage_path, 'mime', a.mime_type, 'ms', a.duration_ms,
                                        'size', a.size_bytes, 'name', a.file_name)
                FROM chat.attachments a WHERE a.message_id = m.id ORDER BY a.position LIMIT 1),
    'person', (SELECT jsonb_build_object('id', e.id, 'name', e.name, 'email', e.email, 'role', e.role,
                                         'department', e.department, 'auth_user_id', e.auth_user_id)
                 FROM public.employees e WHERE e.id = m.sender_id),
    'now', jsonb_build_object('date', v_local::date, 'time', to_char(v_local, 'HH24:MI'),
                              'weekday', btrim(to_char(v_local, 'Day'))),
    'config', cfg - 'people',
    -- the last few turns of this chat, oldest first (voice notes as what was heard)
    'history', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('from', h.who, 'text', h.txt) ORDER BY h.seq)
        FROM (SELECT x.seq,
                     CASE WHEN x.sender_id IS NULL THEN 'ai' ELSE 'person' END AS who,
                     left(COALESCE(x.meta->>'heard', x.body), 3000) AS txt
                FROM chat.messages x
               WHERE x.conversation_id = m.conversation_id AND x.seq < m.seq AND x.deleted_at IS NULL
                 AND x.created_at > now() - interval '3 hours'
                 AND x.kind IN ('text', 'audio')
                 AND NOT COALESCE((x.meta->'ai') ?| ARRAY['welcome', 'note', 'failed'], false)
                 AND COALESCE(x.meta->>'heard', x.body) IS NOT NULL
               ORDER BY x.seq DESC LIMIT 10) h), '[]'::jsonb));
END $$;

-- The server function calls this last: post the answer (or the apology) and close the log.
CREATE OR REPLACE FUNCTION chat._ai_finish(
  p_log bigint, p_ok boolean, p_text text, p_heard text DEFAULT NULL,
  p_usage jsonb DEFAULT '{}'::jsonb, p_queries jsonb DEFAULT '[]'::jsonb, p_error text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  l chat.ai_log;
  v_text text := NULLIF(btrim(COALESCE(p_text, ''), E' \n\r\t'), '');
  v_msg uuid;
BEGIN
  UPDATE chat.ai_log SET
         status = CASE WHEN p_ok THEN 'done' ELSE 'failed' END,
         finished_at = now(),
         model = COALESCE(p_usage->>'model', model),
         input_tokens = COALESCE((p_usage->>'input_tokens')::int, 0),
         output_tokens = COALESCE((p_usage->>'output_tokens')::int, 0),
         cache_read_tokens = COALESCE((p_usage->>'cache_read_tokens')::int, 0),
         cache_write_tokens = COALESCE((p_usage->>'cache_write_tokens')::int, 0),
         cost_usd = COALESCE((p_usage->>'cost_usd')::numeric, 0),
         ms = (p_usage->>'ms')::int,
         steps = (p_usage->>'steps')::int,
         question = COALESCE(NULLIF(left(p_heard, 2000), ''), question),
         answer = left(v_text, 8000),
         queries = COALESCE(p_queries, '[]'::jsonb),
         error = left(p_error, 2000)
   WHERE id = p_log AND status = 'running'
  RETURNING * INTO l;
  IF NOT FOUND THEN RETURN jsonb_build_object('posted', false); END IF;

  IF p_heard IS NOT NULL AND l.message_id IS NOT NULL THEN
    UPDATE chat.messages SET meta = meta || jsonb_build_object('heard', left(p_heard, 3000)) WHERE id = l.message_id;
  END IF;
  IF chat._setting('mode', '"on"'::jsonb) #>> '{}' <> 'on' THEN RETURN jsonb_build_object('posted', false); END IF;

  v_msg := chat._ai_post(l.conversation_id,
    COALESCE(v_text, 'Sorry, I could not answer that just now. Please ask again in a minute.'),
    jsonb_strip_nulls(jsonb_build_object(
      'reply_to', l.message_id,
      'heard', NULLIF(left(p_heard, 600), ''),
      'checks', jsonb_array_length(COALESCE(p_queries, '[]'::jsonb)),
      'failed', CASE WHEN p_ok THEN NULL ELSE true END)));
  RETURN jsonb_build_object('posted', true, 'message_id', v_msg);
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- What the AI may look at
-- ─────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION chat._ai_schemas()
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT ARRAY['public', 'hr', 'cps', 'finance', 'marketing', 'lcs', 'facade', 'cps_archive']
$$;

-- Column names that are never shown, listed or filtered on.
CREATE OR REPLACE FUNCTION chat._ai_secret_column(p_name text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT lower(p_name) ~ '^(pin|otp|p256dh)$'
      OR lower(p_name) ~ '(passw|secret|token|api_key|apikey|private_key|_hash$|^hash$|salt$)'
$$;

-- Removes secret keys from a result, however deep they sit.
CREATE OR REPLACE FUNCTION chat._ai_strip(p jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = '' AS $$
BEGIN
  IF jsonb_typeof(p) = 'object' THEN
    RETURN COALESCE((SELECT jsonb_object_agg(e.key, chat._ai_strip(e.value))
                       FROM jsonb_each(p) e WHERE NOT chat._ai_secret_column(e.key)), '{}'::jsonb);
  ELSIF jsonb_typeof(p) = 'array' THEN
    RETURN COALESCE((SELECT jsonb_agg(chat._ai_strip(e.value) ORDER BY e.ord)
                       FROM jsonb_array_elements(p) WITH ORDINALITY AS e(value, ord)), '[]'::jsonb);
  END IF;
  RETURN p;
END $$;

-- One read-only query. Returns {rows, count, capped}. Raises with a plain reason
-- when the query is refused or fails, so the AI can read the reason and try again.
-- NOTE: the transaction is read-only from here to its end; call it on its own.
CREATE OR REPLACE FUNCTION chat._ai_sql(p_sql text, p_cap int DEFAULT 200)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET statement_timeout = '10s' AS $$
DECLARE
  v     text := regexp_replace(btrim(COALESCE(p_sql, ''), E' \n\r\t'), ';\s*$', '');
  v_cap int := least(greatest(COALESCE(p_cap, 200), 1), 500);
  v_rows jsonb;
  v_n   int;
BEGIN
  IF v !~* '^(select|with)\y' THEN
    RAISE EXCEPTION 'Only one SELECT (or WITH ... SELECT) query is allowed.' USING ERRCODE = '42501';
  END IF;
  IF position(';' IN v) > 0 THEN
    RAISE EXCEPTION 'Only one statement is allowed, and no semicolons inside it.' USING ERRCODE = '42501';
  END IF;
  IF length(v) > 12000 THEN
    RAISE EXCEPTION 'The query is too long.' USING ERRCODE = '42501';
  END IF;
  -- Writes cannot happen: the query runs inside "SELECT * FROM ( ... )" in a read-only
  -- transaction. These are the functions that such a transaction does not stop.
  IF v ~* '\y(set_config|current_setting|dblink\w*|lo_\w+|query_to_\w+|table_to_\w+|cursor_to_\w+|schema_to_\w+|database_to_\w+|nextval|setval|chatbot_exec_sql|http(_\w+)?\s*\()' THEN
    RAISE EXCEPTION 'The query uses a function that is not allowed here (settings, file or network functions).' USING ERRCODE = '42501';
  END IF;
  -- system tables and functions, with or without a schema name in front
  IF v ~* '\y(pg_\w+|information_schema|current_user|session_user|current_role)\y' THEN
    RAISE EXCEPTION 'System tables and functions are not allowed. Use describe_tables to learn the columns.' USING ERRCODE = '42501';
  END IF;
  IF v ~* '\y(auth|vault|storage|realtime|_realtime|pgsodium|graphql|graphql_public|supabase_migrations|supabase_functions|extensions|cron|net|secrets|chat|pgbouncer|_analytics)\s*\.' THEN
    RAISE EXCEPTION 'That schema is not open to the AI. Open schemas: public, hr, cps, finance, marketing, lcs, facade, cps_archive.' USING ERRCODE = '42501';
  END IF;
  IF v ~* '\y(pin|otp|p256dh|\w*passw\w*|\w*secret\w*|\w*token\w*|\w*api_?key\w*|\w*private_key\w*|\w*_hash)\y' THEN
    RAISE EXCEPTION 'PINs, passwords, tokens and keys are not open to the AI. Leave that column out.' USING ERRCODE = '42501';
  END IF;

  SET LOCAL transaction_read_only = on;
  SET LOCAL lock_timeout = '2s';

  BEGIN
    EXECUTE format(E'SELECT COALESCE(jsonb_agg(to_jsonb(_ai_row)), ''[]''::jsonb) FROM (SELECT * FROM (\n%s\n) _ai_q LIMIT %s) _ai_row',
                   v, v_cap + 1) INTO v_rows;
  EXCEPTION
    WHEN query_canceled THEN
      RAISE EXCEPTION 'The query took longer than 10 seconds. Make it smaller: filter by date, or aggregate.' USING ERRCODE = '57014';
    WHEN OTHERS THEN
      RAISE EXCEPTION 'Query failed: %', SQLERRM USING ERRCODE = '42601';
  END;

  v_n := jsonb_array_length(v_rows);
  IF v_n > v_cap THEN v_rows := v_rows - v_cap; END IF;
  IF v_rows::text ~* '"(pin|otp|p256dh|[a-z0-9_]*(passw|secret|token|api_key|apikey|private_key|_hash|salt)[a-z0-9_]*)"\s*:' THEN
    v_rows := chat._ai_strip(v_rows);
  END IF;
  RETURN jsonb_build_object('rows', v_rows, 'count', least(v_n, v_cap), 'capped', v_n > v_cap);
END $$;

-- The table list the AI starts from: one line per table, grouped by schema.
CREATE OR REPLACE FUNCTION chat._ai_tables()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT string_agg(s.line, E'\n' ORDER BY s.ord)
    FROM (
      SELECT array_position(chat._ai_schemas(), n.nspname::text) AS ord,
             n.nspname || ': ' || string_agg(
               -- no row counts here: this text must stay the same from call to call (it is cached)
               c.relname || CASE WHEN c.relkind = 'v' THEN ' (view)' ELSE '' END,
               ', ' ORDER BY c.relname) AS line
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ANY (chat._ai_schemas()) AND c.relkind IN ('r', 'v', 'p')
         AND c.relname !~ '(token|secret|password)' AND c.relname NOT LIKE 'chatbot\_%'
       GROUP BY n.nspname) s
$$;

-- Columns, keys and links of up to 12 tables ("schema.table").
CREATE OR REPLACE FUNCTION chat._ai_describe(p_tables text[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_object_agg(t.name,
           CASE WHEN c.oid IS NULL THEN jsonb_build_object('error', 'no such table; check the table list')
           ELSE jsonb_strip_nulls(jsonb_build_object(
             'kind', CASE WHEN c.relkind = 'v' THEN 'view' END,
             'rows_about', CASE WHEN c.reltuples >= 0 AND c.relkind <> 'v' THEN c.reltuples::bigint END,
             'note', pg_catalog.obj_description(c.oid, 'pg_class'),
             'columns', (SELECT jsonb_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod)
                                          || CASE WHEN d.description IS NOT NULL THEN '  -- ' || left(d.description, 160) ELSE '' END
                                          ORDER BY a.attnum)
                           FROM pg_catalog.pg_attribute a
                           LEFT JOIN pg_catalog.pg_description d ON d.objoid = c.oid AND d.objsubid = a.attnum
                          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                            AND NOT chat._ai_secret_column(a.attname::text)),
             'primary_key', (SELECT jsonb_agg(a.attname ORDER BY k.ord)
                               FROM pg_catalog.pg_index i
                               CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                               JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                              WHERE i.indrelid = c.oid AND i.indisprimary),
             'links', (SELECT jsonb_agg(pg_catalog.pg_get_constraintdef(f.oid))
                         FROM pg_catalog.pg_constraint f WHERE f.conrelid = c.oid AND f.contype = 'f'),
             'allowed_values', (SELECT jsonb_agg(pg_catalog.pg_get_constraintdef(k.oid))
                                  FROM pg_catalog.pg_constraint k
                                 WHERE k.conrelid = c.oid AND k.contype = 'c'
                                   AND length(pg_catalog.pg_get_constraintdef(k.oid)) < 600)))
           END), '{}'::jsonb)
    FROM (SELECT DISTINCT lower(btrim(x)) AS name FROM unnest(p_tables[1:12]) x) t
    LEFT JOIN pg_catalog.pg_namespace n
           ON n.nspname = split_part(t.name, '.', 1) AND n.nspname = ANY (chat._ai_schemas())
    LEFT JOIN pg_catalog.pg_class c
           ON c.relnamespace = n.oid AND c.relname = split_part(t.name, '.', 2) AND c.relkind IN ('r', 'v', 'p')
          AND c.relname !~ '(token|secret|password)'
$$;

-- The most common values of one column, with how many rows have each.
CREATE OR REPLACE FUNCTION chat._ai_sample(p_table text, p_column text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' SET statement_timeout = '10s' AS $$
DECLARE
  v_schema text := split_part(lower(btrim(p_table)), '.', 1);
  v_table  text := split_part(lower(btrim(p_table)), '.', 2);
  v_col    text := lower(btrim(p_column));
  v_out    jsonb;
BEGIN
  IF NOT (v_schema = ANY (chat._ai_schemas())) OR chat._ai_secret_column(v_col) OR v_table ~ '(token|secret|password)'
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'v', 'p')
                      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                     WHERE n.nspname = v_schema AND c.relname = v_table AND a.attname = v_col
                       AND a.attnum > 0 AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'No such table or column. Write the table as schema.table and check describe_tables.' USING ERRCODE = '42703';
  END IF;
  SET LOCAL transaction_read_only = on;
  SET LOCAL lock_timeout = '2s';
  EXECUTE format('SELECT COALESCE(jsonb_agg(jsonb_build_object(''value'', s.v, ''rows'', s.n) ORDER BY s.n DESC), ''[]''::jsonb)
                    FROM (SELECT left(%1$I::text, 80) AS v, count(*) AS n FROM %2$I.%3$I GROUP BY 1 ORDER BY 2 DESC LIMIT 40) s',
                 v_col, v_schema, v_table) INTO v_out;
  RETURN v_out;
END $$;

-- A person by name (or part of it, or email): their ids in each system.
CREATE OR REPLACE FUNCTION chat._ai_find_person(p_name text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH q AS (SELECT lower(btrim(COALESCE(p_name, ''))) AS s),
  hits AS (
    SELECT e.*, row_number() OVER (ORDER BY e.is_active DESC, (lower(e.name) LIKE '%' || q.s || '%') DESC,
                                            public.similarity(lower(e.name), q.s) DESC, e.name) AS rn
      FROM public.employees e, q
     WHERE length(q.s) >= 2
       AND (lower(e.name) LIKE '%' || q.s || '%' OR lower(e.email) LIKE '%' || q.s || '%'
            OR public.similarity(lower(e.name), q.s) > 0.3
            OR EXISTS (SELECT 1 FROM regexp_split_to_table(lower(e.name), '\s+') w WHERE public.similarity(w, q.s) > 0.5))
     ORDER BY rn LIMIT 8)
  SELECT COALESCE(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
           'name', h.name, 'email', h.email, 'active', h.is_active,
           'hub_role', h.role, 'department', h.department, 'is_head', h.is_head,
           'public.employees.id', h.id,
           'auth_user_id', h.auth_user_id,
           'cps.cps_users.id', (SELECT u.id FROM cps.cps_users u WHERE lower(u.email) = lower(h.email) LIMIT 1),
           'finance.employees.id', (SELECT f.id FROM finance.employees f WHERE lower(f.email) = lower(h.email) LIMIT 1)))
           ORDER BY h.rn),
         '[]'::jsonb)
    FROM hits h
$$;

-- Company rules the AI must know that the older business-rules note does not cover.
CREATE OR REPLACE FUNCTION chat._ai_notes()
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT $t$### [people] One person, several ids
public.employees is the master list (id, auth_user_id, name, email, role, department, is_head, is_active). "Staff" / "employees" means is_active = true unless the question says otherwise.
- hr tables point at public.employees.id (hr.attendance.employee_id, hr.employee_profile.employee_id, hr.leave_requests.employee_id).
- hr.employees is an older HR copy of the list (same ids, the name column is full_name, and it also holds people who have left). Use public.employees for names and for who is active.
- Task tables (public.del_tasks.assigned_to / assigned_by / verified_by, public.del_points) hold the LOGIN id = public.employees.auth_user_id, not employees.id.
- cps.cps_users and finance.employees are separate lists; match a person by email. finance.employees links to the login through auth_id.
Always resolve a named person with find_person first.

### [hr] Attendance
hr.attendance has one row per punch: employee_id, type ('check_in' or 'check_out'), recorded_at (timestamptz), site fields, site_match. A day is the India day: (recorded_at AT TIME ZONE 'Asia/Kolkata')::date.
- "Punched in today" = has a 'check_in' row on that India day. First punch-in time = min(recorded_at) of the day's check_in rows; show times in India time.
- Who MUST punch in: active employees with hr.employee_profile.attendance_required = true. Others are not counted as absent.
- A day off: a row in hr.holidays (holiday_date) for that day, or the weekday is in hr.attendance_settings.weekend_dows (0 = Sunday) and the person's hr.employee_profile.works_sunday is false.
- On leave: a row in hr.leave_requests with status in ('pending','approved') and the day between start_date and end_date. Say "on leave (pending)" when it is not yet approved.
- "Absent" / "not punched in" on a working day = must punch in, no check_in that day, not on leave. Always give the three numbers: must punch in, punched in, on leave.
- site_match tells whether the phone was at a company site ('no_gps' = location was off). Check the real values with sample_values before filtering.

### [tasks] Tasks given to people
public.del_tasks: title, description, assigned_to, assigned_by (login ids), task_date (the due day), due_time, status, submitted_at, verified_at, reject_reason, is_archived, role_group (team). Ignore is_archived = true.
- Open = status in ('assigned','in_progress'). Waiting for approval = status in ('submitted','under_review'). Done = 'completed'. 'rejected' and 'cancelled' are closed without being done.
- Overdue = open and task_date before today's India date.
- Proof of work is in public.del_submissions (task_id, raw_text, attachments).

### [projects] Sites and projects
public.projects is the one project list for all systems (active flag and names there). cps and finance carry their own project/site names; bridge through public.project_map as the business rules say.$t$
$$;

-- Everything the server function needs to brief the AI. Changes rarely, so it caches well.
CREATE OR REPLACE FUNCTION chat._ai_brief()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rules text;
BEGIN
  BEGIN
    v_rules := public.chatbot_semantics_doc();
  EXCEPTION WHEN OTHERS THEN
    v_rules := NULL;   -- the older note is a bonus; the AI still works without it
  END;
  RETURN jsonb_build_object('rules', v_rules, 'notes', chat._ai_notes(), 'tables', chat._ai_tables());
END $$;

-- ─────────────────────────────────────────────────────────────────────────────
-- Safety net and admin screen
-- ─────────────────────────────────────────────────────────────────────────────
-- A question that got no answer in 5 minutes (the server function died): say sorry.
CREATE OR REPLACE FUNCTION chat._ai_tick()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN SELECT l.id FROM chat.ai_log l
            WHERE l.status = 'running' AND l.job = 'agent' AND l.started_at < now() - interval '5 minutes'
            ORDER BY l.id LIMIT 20 LOOP
    PERFORM chat._ai_finish(r.id, false, NULL, NULL, '{}'::jsonb, '[]'::jsonb, 'no answer within 5 minutes');
    n := n + 1;
  END LOOP;
  UPDATE chat.ai_log SET status = 'failed', finished_at = now(), error = 'no result within 15 minutes'
   WHERE status = 'running' AND job <> 'agent' AND started_at < now() - interval '15 minutes';
  RETURN jsonb_build_object('closed', n);
END $$;

CREATE OR REPLACE FUNCTION chat.admin_ai()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_me uuid := chat._require_superadmin();
  cfg  jsonb := chat._ai_cfg();
  v_month timestamptz := date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';
BEGIN
  RETURN jsonb_build_object(
    'enabled', chat._setting('ai_enabled', 'false'::jsonb),
    'config', cfg,
    'people', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'in_chat', chat._allowed(e.id)) ORDER BY e.name)
                          FROM public.employees e WHERE (cfg->'people') ? e.id::text), '[]'::jsonb),
    'superadmins', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'in_chat', chat._allowed(e.id)) ORDER BY e.name)
                               FROM chat.user_roles ur JOIN public.employees e ON e.id = ur.employee_id AND e.is_active
                              WHERE ur.role = 'superadmin'), '[]'::jsonb),
    'month', jsonb_build_object(
      'spent_usd', chat._ai_spent(),
      'questions', (SELECT count(*) FROM chat.ai_log l WHERE l.job = 'agent' AND l.started_at >= v_month),
      'failed', (SELECT count(*) FROM chat.ai_log l WHERE l.job = 'agent' AND l.started_at >= v_month AND l.status = 'failed'),
      'by_job', COALESCE((SELECT jsonb_object_agg(x.job, x.cost)
                            FROM (SELECT l.job, sum(l.cost_usd) AS cost FROM chat.ai_log l
                                   WHERE l.started_at >= v_month GROUP BY l.job) x), '{}'::jsonb)),
    'recent', COALESCE((
      SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id DESC)
        FROM (SELECT l.id, l.started_at AS at, chat._name_of(l.employee_id) AS name, l.status, l.voice,
                     left(l.question, 300) AS question, left(l.answer, 600) AS answer,
                     l.cost_usd, l.ms, l.steps, l.error,
                     (SELECT COALESCE(jsonb_agg(q.value->>'sql'), '[]'::jsonb) FROM jsonb_array_elements(l.queries) q) AS sql
                FROM chat.ai_log l WHERE l.job = 'agent'
               ORDER BY l.id DESC LIMIT 30) x), '[]'::jsonb));
END $$;

-- Checks for the AI settings, added to the earlier ones.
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
  ELSIF p_key IN ('reminders_enabled', 'tasks_enabled', 'ai_enabled') THEN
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
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'chat-ai') THEN
    PERFORM cron.unschedule('chat-ai');
  END IF;
  PERFORM cron.schedule('chat-ai', '* * * * *', 'SELECT chat._ai_tick()');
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
