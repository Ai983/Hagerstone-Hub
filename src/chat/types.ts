// Shapes returned by the chat.* database functions (see supabase/sql/chat_02_functions.sql).

export type ChatRole = 'superadmin' | 'admin' | 'member' | 'none'
export type MessageKind = 'text' | 'image' | 'video' | 'file' | 'audio' | 'system' | 'call' | 'poll'

export interface Person {
  id: string
  name: string
  designation: string | null
  department: string | null
  role: string
  is_head: boolean
  active: boolean
  chat_role: ChatRole
  avatar_path: string | null
  about: string | null
  last_seen_at: string | null
}

export interface Attachment {
  id?: string
  path: string
  name: string | null
  mime: string | null
  size: number | null
  w: number | null
  h: number | null
  ms: number | null
  thumb: string | null
  wave: number[] | null
}

export interface Reaction {
  e: string
  by: string
}

export interface ReplyRef {
  id: string
  sender_id: string | null
  bot: string | null
  kind: MessageKind
  body: string | null
  deleted: boolean
}

export interface Message {
  id: string
  conversation_id: string
  /** null while the message only exists on this device (not yet saved on the server). */
  seq: number | null
  sender_id: string | null
  bot: string | null
  kind: MessageKind
  body: string | null
  reply_to: ReplyRef | null
  forwarded: boolean
  mention_all: boolean
  mentions: string[]
  attachments: Attachment[]
  reactions: Reaction[]
  meta: Record<string, unknown>
  /** Who has acknowledged. null/absent = this message does not ask for acknowledgement. */
  acks?: string[] | null
  /** Only on a poll message. */
  poll?: Poll | null
  created_at: string
  edited_at: string | null
  edited_by_admin: boolean
  deleted: boolean
  deleted_by_admin: boolean
  /** Only on this device: waiting to be sent, or refused by the server. */
  local?: 'sending' | 'failed'
  error?: string
}

export interface Conversation {
  id: string
  type: 'dm' | 'group'
  title: string | null
  description: string | null
  avatar_path: string | null
  origin: 'manual' | 'auto_company' | 'auto_team' | 'auto_project' | 'bot'
  project_id: string | null
  team: string | null
  only_admins_post: boolean
  created_by: string | null
  created_at: string
  /** The other person in a private chat (yourself in "message yourself"). */
  other_id: string | null
  last_seq: number
  last_message_at: string
  last_message: Message | null
  member_count: number
  is_member: boolean
  has_left: boolean
  my_role: 'admin' | 'member' | null
  can_manage: boolean
  history_from_seq: number
  last_read_seq: number
  muted_until: string | null
  pinned_at: string | null
  /** The message pinned under the chat header, if any. */
  pinned_message?: PinnedRef | null
  archived: boolean
  unread: number
  unread_mention: boolean
  /** My message with seq <= others_read_seq has been read by everyone else. */
  others_read_seq: number
  others_delivered_seq: number
}

export interface Bootstrap {
  me: string
  role: ChatRole
  mode: 'on' | 'read_only' | 'off'
  edit_window_minutes: number
  delete_window_hours: number
  max_body_chars: number
  /** Biggest single file that can be sent, in MB. */
  max_file_mb: number
  /** File endings that are never accepted (programs and scripts). */
  blocked_file_types: string[]
  /** Public half of the key that signs our notifications; browsers subscribe with it. null = notifications not set up. */
  vapid_public_key: string | null
  server_time: string
  profile: { about: string | null; avatar_path: string | null; prefs: Record<string, unknown>; notice_accepted_at: string | null } | null
}

export interface Poll {
  options: string[]
  multi: boolean
  closed: boolean
  /** o = option number (from 0), by = who. */
  votes: { o: number; by: string }[]
}

export interface PinnedRef {
  id: string
  seq: number
  kind: MessageKind
  sender_id: string | null
  bot: string | null
  body: string | null
}

/** A link preview made by the server (message.meta.link). */
export interface LinkMeta {
  url: string
  title: string
  description?: string
  site?: string
  /** Path of the preview picture in our own storage. */
  image?: string
}

/** A button under a bot message (message.meta.action). */
export interface ActionMeta {
  url: string
  label: string
}

/** A voice call, as the server reports it (chat.call_* functions). */
export interface Call {
  id: string
  conversation_id: string
  caller_id: string
  callee_id: string
  video: boolean
  status: 'ringing' | 'active' | 'ended'
  outcome: CallOutcome | null
  created_at: string
  answered_at: string | null
  ended_at: string | null
  /** seconds of ringing left, counted by the server */
  ring_left: number
  /** how long they talked, in seconds */
  seconds: number
}
export type CallOutcome = 'completed' | 'missed' | 'declined' | 'busy'

/** The line a finished call leaves in the chat (message.meta.call, on a message of kind 'call'). */
export interface CallMeta {
  id: string
  video: boolean
  outcome: CallOutcome
  seconds: number
}

/** The Hub task made from a message (message.meta.task). */
export interface TaskMeta {
  id: string
  title: string
  to: string | null
  by: string
  at: string
}

export interface AckStatus {
  acked: { employee_id: string; at: string }[]
  pending: string[]
  can_remind: boolean
  reminded_at: string | null
}

export interface Scheduled {
  id: string
  conversation_id: string
  body: string
  send_at: string
  state: 'pending' | 'failed'
  error: string | null
  created_at: string
  mentions: string[]
  mention_all: boolean
}

export interface Health {
  at: string
  mode: string
  messages_today: number
  messages_7d: number
  people_today: number
  people_total: number
  people_with_devices: number
  devices: number
  push_24h: { sent: number; failed: number; skipped: number; waiting: number; stuck: number }
  scheduled: { waiting: number; late: number; failed_7d: number }
  nudges_24h: { sent: number; failed: number }
  errors_24h: number
  errors_by_kind: { kind: string; count: number; people: number }[]
  errors_recent: { at: string; kind: string; detail: string | null; employee_id: string | null; device: string | null }[]
  jobs: { job: string; schedule: string; active: boolean; last_run: string | null; last_status: string | null; failures_24h: number }[]
  files_bytes: number
  /** the server disk, measured every 30 minutes; null until the first report */
  disk?: { used_pct: number; free_gb: number; total_gb: number; at: string } | null
  database_bytes: number
}

export interface GroupMember {
  employee_id: string
  role: 'admin' | 'member'
  joined_at: string
}

export interface MessageInfoRow {
  employee_id: string
  delivered_at: string | null
  read_at: string | null
}

export type TickState = 'sending' | 'failed' | 'sent' | 'delivered' | 'read'

/** What is waiting in the device's offline queue. */
export interface OutboxItem {
  id: string
  conversation_id: string
  kind: MessageKind
  body: string | null
  reply_to: string | null
  mentions: string[]
  mention_all: boolean
  forwarded: boolean
  created_at: string
  /** Files this message carries (photo, video, document, voice note). */
  attachments?: Attachment[]
  /** The files themselves, kept until they are uploaded. Gone once the upload is done. */
  files?: { path: string; blob: Blob; mime: string }[]
  /** Set when the server refused it; it stays in the queue until retried or discarded. */
  failed?: string
  /** A copy of the on-screen message so it can be redrawn after a reload. */
  preview: Message
}
