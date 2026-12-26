-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 03: who may listen on which Realtime channel
-- ═════════════════════════════════════════════════════════════════════════════
-- Apply after chat_02_functions.sql. realtime.messages belongs to Supabase's
-- own role, so run THIS file as supabase_admin (see LIVE-SERVER.md):
--   psql "<url with supabase_admin>" -v ON_ERROR_STOP=1 -1 -f chat_03_realtime.sql
-- Safe to re-run.
--
-- Two kinds of private channel:
--   chat:user:<auth uid>        one per person. Only the server writes to it
--                               (realtime.send in the chat functions); only that
--                               person may listen. Carries messages, ticks, etc.
--   chat:conv:<conversation id> joined while a chat is open. Members may listen
--                               and send short-lived signals (typing). Nothing on
--                               it is stored or trusted.
-- These policies only apply to PRIVATE channels. The Hub's existing public
-- postgres_changes subscriptions are not affected.

DROP POLICY IF EXISTS chat_user_inbox_listen ON realtime.messages;
CREATE POLICY chat_user_inbox_listen ON realtime.messages
  FOR SELECT TO authenticated
  USING (realtime.topic() = 'chat:user:' || (SELECT auth.uid())::text AND (SELECT chat.me()) IS NOT NULL);

DROP POLICY IF EXISTS chat_conv_listen ON realtime.messages;
CREATE POLICY chat_conv_listen ON realtime.messages
  FOR SELECT TO authenticated
  USING (realtime.topic() LIKE 'chat:conv:%' AND chat.rt_can_join(realtime.topic()));

DROP POLICY IF EXISTS chat_conv_signal ON realtime.messages;
CREATE POLICY chat_conv_signal ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (realtime.topic() LIKE 'chat:conv:%' AND chat.rt_can_join(realtime.topic()));
