-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 01: schema and tables
-- ═════════════════════════════════════════════════════════════════════════════
-- Apply on the LIVE server (see LIVE-SERVER.md), as role postgres:
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -1 -f chat_01_schema.sql
-- Safe to re-run: every statement is IF NOT EXISTS / idempotent.
--
-- Access model: the browser NEVER reads or writes these tables directly.
-- Row-level security is on with no policies (= deny all) and no table grants
-- go to `authenticated`. Everything goes through the SECURITY DEFINER functions
-- in chat_02_functions.sql, which check who the caller is on every call.
--
-- People are keyed on public.employees(id). Realtime topics use auth.users(id).

CREATE SCHEMA IF NOT EXISTS chat;

GRANT USAGE ON SCHEMA chat TO authenticated, service_role;
-- New functions must not be callable by everyone by default (anon inherits
-- EXECUTE through PUBLIC). Each API function is granted explicitly in file 02.
ALTER DEFAULT PRIVILEGES IN SCHEMA chat REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA chat GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA chat GRANT ALL ON SEQUENCES TO service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- Settings (kill switch and tunables; changed by a superadmin, no redeploy)
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chat.settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES public.employees(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO chat.settings (key, value) VALUES
  ('mode',                  '"on"'),      -- on | read_only | off
  ('edit_window_minutes',   '15'),
  ('delete_window_hours',   '48'),
  ('max_body_chars',        '8000'),
  ('rate_limit_per_10s',    '30'),
  ('audit_grant_minutes',   '30'),
  -- Who may use chat (and Hub location): "everyone", or "pilot" = only the
  -- people listed in pilot_employees. A new install starts locked.
  ('access',                '"pilot"'),
  ('pilot_employees',       '[]')
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────────
-- Chat roles. No row = role comes from the Hub (admin/founder → superadmin,
-- head/management → admin, else member). A row here overrides that.
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chat.user_roles (
  employee_id uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('superadmin','admin','member')),
  set_by      uuid REFERENCES public.employees(id),
  set_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chat.profiles (
  employee_id  uuid PRIMARY KEY REFERENCES public.employees(id) ON DELETE CASCADE,
  avatar_path  text,
  about        text,
  last_seen_at timestamptz,
  prefs        jsonb NOT NULL DEFAULT '{}'::jsonb,   -- language, wifi-only media …
  notice_accepted_at timestamptz,                    -- first-run notice (records, location, AI)
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ─────────────────────────────────────────────────────────────────────────────
-- Conversations
-- ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chat.conversations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type             text NOT NULL CHECK (type IN ('dm','group')),
  title            text,
  description      text,
  avatar_path      text,
  -- Where the group came from. Auto groups cannot be left by members.
  origin           text NOT NULL DEFAULT 'manual'
                   CHECK (origin IN ('manual','auto_company','auto_team','auto_project')),
  origin_key       text,                 -- team id or project id for auto groups
  project_id       uuid REFERENCES public.projects(id) ON DELETE SET NULL,
  team             text,                 -- Hub role id for team groups
  dm_key           text UNIQUE,          -- '<lower uuid>:<higher uuid>' for dm
  only_admins_post boolean NOT NULL DEFAULT false,
  created_by       uuid REFERENCES public.employees(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  last_seq         bigint NOT NULL DEFAULT 0,
  last_message_id  uuid,
  last_message_at  timestamptz,
  -- For future AI training. NULL = not decided yet.
  training_ok      boolean,
  CONSTRAINT conversations_dm_has_key CHECK (type <> 'dm' OR dm_key IS NOT NULL),
  CONSTRAINT conversations_group_has_title CHECK (type <> 'group' OR title IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS conversations_origin_key_uq
  ON chat.conversations (origin, origin_key) WHERE origin <> 'manual';

CREATE TABLE IF NOT EXISTS chat.members (
  conversation_id     uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  employee_id         uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  role                text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  added_by            uuid REFERENCES public.employees(id),
  joined_at           timestamptz NOT NULL DEFAULT now(),
  left_at             timestamptz,
  left_seq            bigint,                    -- can read up to here after leaving
  history_from_seq    bigint NOT NULL DEFAULT 0, -- sees messages with seq > this
  cleared_before_seq  bigint NOT NULL DEFAULT 0, -- "clear chat" for this person
  last_delivered_seq  bigint NOT NULL DEFAULT 0,
  last_read_seq       bigint NOT NULL DEFAULT 0,
  muted_until         timestamptz,
  pinned_at           timestamptz,
  archived            boolean NOT NULL DEFAULT false,
  PRIMARY KEY (conversation_id, employee_id)
);
CREATE INDEX IF NOT EXISTS members_employee_idx ON chat.members (employee_id);

-- ─────────────────────────────────────────────────────────────────────────────
-- Messages
-- ─────────────────────────────────────────────────────────────────────────────
-- id is generated on the device, so a retried send can never create a duplicate.
-- seq is a per-conversation running number assigned by the server; it is what
-- ordering, ticks and "what did I miss" are built on.
CREATE TABLE IF NOT EXISTS chat.messages (
  id               uuid PRIMARY KEY,
  conversation_id  uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  seq              bigint NOT NULL,
  sender_id        uuid REFERENCES public.employees(id),   -- NULL for system / bot
  bot_name         text,
  kind             text NOT NULL
                   CHECK (kind IN ('text','image','video','file','audio','system','call','poll')),
  body             text,
  reply_to_id      uuid REFERENCES chat.messages(id) ON DELETE SET NULL,
  forwarded        boolean NOT NULL DEFAULT false,
  mention_all      boolean NOT NULL DEFAULT false,
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  client_ts        timestamptz,
  edited_at        timestamptz,
  edited_by        uuid REFERENCES public.employees(id),
  deleted_at       timestamptz,
  deleted_by       uuid REFERENCES public.employees(id),
  training_excluded boolean,
  UNIQUE (conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS messages_sender_recent_idx ON chat.messages (sender_id, created_at DESC);
CREATE INDEX IF NOT EXISTS messages_body_trgm_idx
  ON chat.messages USING gin (body public.gin_trgm_ops) WHERE deleted_at IS NULL;  -- pg_trgm lives in public on this server

CREATE TABLE IF NOT EXISTS chat.attachments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id      uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  position        int  NOT NULL DEFAULT 0,
  storage_path    text NOT NULL,
  file_name       text,
  mime_type       text,
  size_bytes      bigint,
  width           int,
  height          int,
  duration_ms     int,
  thumb           text,     -- tiny blurred preview (data URL)
  waveform        jsonb     -- voice-note bars
);
CREATE INDEX IF NOT EXISTS attachments_message_idx ON chat.attachments (message_id);
CREATE INDEX IF NOT EXISTS attachments_conversation_idx ON chat.attachments (conversation_id);

CREATE TABLE IF NOT EXISTS chat.mentions (
  message_id      uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  employee_id     uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  seq             bigint NOT NULL,
  PRIMARY KEY (message_id, employee_id)
);
CREATE INDEX IF NOT EXISTS mentions_employee_idx ON chat.mentions (employee_id, conversation_id, seq);

CREATE TABLE IF NOT EXISTS chat.reactions (
  message_id      uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  employee_id     uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  emoji           text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, employee_id)
);

CREATE TABLE IF NOT EXISTS chat.starred (
  message_id  uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, employee_id)
);

-- "Delete for me": the message stays for everyone else.
CREATE TABLE IF NOT EXISTS chat.hidden_messages (
  message_id  uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, employee_id)
);

-- One row each time someone catches up in a chat (not one per message).
-- "When did X read message N?" = earliest row with kind='read' and upto_seq >= N.
CREATE TABLE IF NOT EXISTS chat.read_log (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  conversation_id uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  employee_id     uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('delivered','read')),
  upto_seq        bigint NOT NULL,
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS read_log_lookup_idx
  ON chat.read_log (conversation_id, kind, employee_id, upto_seq);

-- Original content of every edit and delete. Nothing is ever hard-deleted.
CREATE TABLE IF NOT EXISTS chat.message_audit (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id      uuid NOT NULL,
  conversation_id uuid NOT NULL,
  action          text NOT NULL CHECK (action IN ('edit','delete','admin_edit','admin_delete')),
  old_body        text,
  old_meta        jsonb,
  actor_id        uuid REFERENCES public.employees(id),
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_audit_message_idx ON chat.message_audit (message_id);

-- Superadmin access to a private chat: time-limited, with a reason, logged forever.
CREATE TABLE IF NOT EXISTS chat.audit_grants (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  superadmin_id   uuid NOT NULL REFERENCES public.employees(id),
  conversation_id uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  reason          text NOT NULL,
  granted_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_grants_lookup_idx
  ON chat.audit_grants (superadmin_id, conversation_id, expires_at);

-- ─────────────────────────────────────────────────────────────────────────────
-- Work features (functions in chat_08_work.sql)
-- ─────────────────────────────────────────────────────────────────────────────
-- One pinned message per chat, shown under the chat header.
ALTER TABLE chat.conversations ADD COLUMN IF NOT EXISTS pinned_message_id uuid REFERENCES chat.messages(id) ON DELETE SET NULL;
ALTER TABLE chat.conversations ADD COLUMN IF NOT EXISTS pinned_by uuid REFERENCES public.employees(id);
ALTER TABLE chat.conversations ADD COLUMN IF NOT EXISTS pinned_at timestamptz;

-- The bot's one-person chats ("Hagerstone Bot") are a group kind of their own.
ALTER TABLE chat.conversations DROP CONSTRAINT IF EXISTS conversations_origin_check;
ALTER TABLE chat.conversations ADD CONSTRAINT conversations_origin_check
  CHECK (origin IN ('manual','auto_company','auto_team','auto_project','bot'));

-- A forwarded message points at the original file, so files are looked up by path.
CREATE INDEX IF NOT EXISTS attachments_path_idx ON chat.attachments (storage_path);

-- "Please acknowledge": who has tapped Acknowledge on a message that asks for it.
CREATE TABLE IF NOT EXISTS chat.acks (
  message_id  uuid NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  acked_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, employee_id)
);

-- Polls. The question is the message body; the poll row is written just before
-- its message, hence the deferred link.
CREATE TABLE IF NOT EXISTS chat.polls (
  message_id uuid PRIMARY KEY REFERENCES chat.messages(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  options    jsonb NOT NULL,           -- ["Option one", "Option two", …]
  multi      boolean NOT NULL DEFAULT false,
  closed_at  timestamptz,
  closed_by  uuid REFERENCES public.employees(id)
);
CREATE TABLE IF NOT EXISTS chat.poll_votes (
  message_id  uuid NOT NULL REFERENCES chat.polls(message_id) ON DELETE CASCADE,
  option_idx  int  NOT NULL,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  voted_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, employee_id, option_idx)
);

-- Messages written now, sent later by a job that runs every minute.
CREATE TABLE IF NOT EXISTS chat.scheduled_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES chat.conversations(id) ON DELETE CASCADE,
  sender_id        uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  body             text NOT NULL,
  mentions         uuid[],
  mention_all      boolean NOT NULL DEFAULT false,
  send_at          timestamptz NOT NULL,
  state            text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','cancelled','failed')),
  sent_message_id  uuid,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scheduled_due_idx ON chat.scheduled_messages (send_at) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS scheduled_sender_idx ON chat.scheduled_messages (sender_id, state);

-- WhatsApp nudges sent for unread chat messages (at most one per person per hour).
CREATE TABLE IF NOT EXISTS chat.nudge_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id uuid NOT NULL REFERENCES public.employees(id) ON DELETE CASCADE,
  unread      int NOT NULL DEFAULT 0,
  ok          boolean,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nudge_log_employee_idx ON chat.nudge_log (employee_id, created_at DESC);

-- Problems reported by the app itself (a send that failed for good, …), for the health panel.
CREATE TABLE IF NOT EXISTS chat.client_errors (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employee_id uuid REFERENCES public.employees(id) ON DELETE SET NULL,
  kind        text NOT NULL,
  detail      text,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS client_errors_recent_idx ON chat.client_errors (created_at DESC);

INSERT INTO chat.settings (key, value) VALUES
  ('nudge_enabled',        'false'),     -- WhatsApp nudge for unread mentions / private messages
  ('nudge_after_minutes',  '10'),
  ('nudge_hours',          '{"from": "09:30", "to": "19:00", "days": [1,2,3,4,5,6]}')   -- India time; 1 = Monday
ON CONFLICT (key) DO NOTHING;

-- ─────────────────────────────────────────────────────────────────────────────
-- Lock every table: RLS on, no policies, no grants to the browser roles.
-- ─────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'chat' LOOP
    EXECUTE format('ALTER TABLE chat.%I ENABLE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format('REVOKE ALL ON chat.%I FROM PUBLIC, anon, authenticated', t.tablename);
    EXECUTE format('GRANT ALL ON chat.%I TO service_role', t.tablename);
  END LOOP;
END $$;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA chat TO service_role;
