import { supabase } from '../../lib/supabase'
import type {
  AckStatus, AdminAi, AdminAiReader, AdminReminders, AdminSetup, AdminTasks, AiStatus, Bootstrap, Call, Conversation, GroupMember, Health, Message, MessageInfoRow, MyTasks,
  OutboxItem, Person, Reaction, Scheduled, Task, TaskCard,
} from '../types'

/**
 * Every chat read and write goes through a database function in the `chat`
 * schema. The browser has no direct access to the chat tables.
 */
export class ChatError extends Error {
  code: string | undefined
  /** true = the server refused it and a retry will not help. false = network trouble, try again. */
  permanent: boolean

  constructor(message: string, code: string | undefined, permanent: boolean) {
    super(message)
    this.name = 'ChatError'
    this.code = code
    this.permanent = permanent
  }
}

/** SQLSTATE classes that mean "the request itself is wrong", plus PostgREST's own errors. */
const PERMANENT = /^(22|23|42|P0|PGRST)/

export function toChatError(err: { message?: string; code?: string } | null | undefined): ChatError {
  const code = err?.code || undefined
  const raw = err?.message || 'Something went wrong'
  const permanent = !!code && PERMANENT.test(code)
  const message = permanent ? raw.replace(/^chat:\s*/i, '') : 'No connection. Will try again.'
  return new ChatError(message.charAt(0).toUpperCase() + message.slice(1), code, permanent)
}

async function rpc<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  let res
  try {
    res = await supabase.schema('chat').rpc(fn, args)
  } catch (e) {
    throw toChatError({ message: e instanceof Error ? e.message : String(e) })
  }
  if (res.error) throw toChatError(res.error)
  return res.data as T
}

export const api = {
  bootstrap: () => rpc<Bootstrap>('bootstrap'),
  directory: () => rpc<Person[]>('directory'),
  listConversations: () => rpc<Conversation[]>('list_conversations'),
  getConversation: (id: string) => rpc<Conversation>('get_conversation', { p_conversation: id }),

  getMessages: (id: string, opts: { before?: number; after?: number; limit?: number } = {}) =>
    rpc<Message[]>('get_messages', {
      p_conversation: id,
      p_before_seq: opts.before ?? null,
      p_after_seq: opts.after ?? null,
      p_limit: opts.limit ?? 50,
    }),

  /** photos + videos, documents + voice notes, or messages with a link; newest first */
  listMedia: (id: string, kind: 'media' | 'docs' | 'links', before?: number) =>
    rpc<Message[]>('list_media', { p_conversation: id, p_kind: kind, p_before_seq: before ?? null, p_limit: 60 }),

  sendMessage: (item: OutboxItem) =>
    rpc<Message>('send_message', {
      p_id: item.id,
      p_conversation: item.conversation_id,
      p_kind: item.kind,
      p_body: item.body,
      p_reply_to: item.reply_to,
      p_mentions: item.mentions.length ? item.mentions : null,
      p_mention_all: item.mention_all,
      p_attachments: item.attachments?.length ? item.attachments : null,
      p_forwarded: item.forwarded,
      p_client_ts: item.created_at,
    }),

  markDelivered: () => rpc<null>('mark_delivered'),
  markRead: (id: string, upto: number) => rpc<{ last_read_seq: number } | null>('mark_read', { p_conversation: id, p_upto_seq: upto }),

  editMessage: (id: string, body: string, mentions: string[] | null) =>
    rpc<Message>('edit_message', { p_message: id, p_body: body, p_mentions: mentions }),
  deleteMessage: (id: string, forEveryone: boolean) =>
    rpc<Message | { hidden: true }>('delete_message', { p_message: id, p_for_everyone: forEveryone }),
  react: (id: string, emoji: string | null) => rpc<Reaction[]>('react', { p_message: id, p_emoji: emoji }),
  star: (id: string, on: boolean) => rpc<null>('star', { p_message: id, p_on: on }),
  starred: () => rpc<Message[]>('starred_messages'),
  messageInfo: (id: string) => rpc<MessageInfoRow[]>('message_info', { p_message: id }),
  search: (query: string, conversation?: string) =>
    rpc<Message[]>('search_messages', { p_query: query, p_conversation: conversation ?? null }),

  startDm: (other: string) => rpc<string>('start_dm', { p_other: other }),
  createGroup: (title: string, members: string[], description?: string, onlyAdminsPost = false) =>
    rpc<string>('create_group', {
      p_title: title,
      p_member_ids: members,
      p_description: description ?? null,
      p_only_admins_post: onlyAdminsPost,
    }),
  groupInfo: (id: string) => rpc<{ conversation: Conversation; members: GroupMember[] }>('group_info', { p_conversation: id }),
  addMembers: (id: string, members: string[], showHistory: boolean) =>
    rpc<number>('add_members', { p_conversation: id, p_member_ids: members, p_show_history: showHistory }),
  removeMember: (id: string, employee: string) => rpc<null>('remove_member', { p_conversation: id, p_employee: employee }),
  leaveGroup: (id: string) => rpc<null>('leave_group', { p_conversation: id }),
  setMemberRole: (id: string, employee: string, role: 'admin' | 'member') =>
    rpc<null>('set_member_role', { p_conversation: id, p_employee: employee, p_role: role }),
  /** avatarPath: a path sets the photo, '' removes it, leaving it out keeps it. */
  updateGroup: (id: string, patch: { title?: string; description?: string; onlyAdminsPost?: boolean; avatarPath?: string }) =>
    rpc<null>('update_group', {
      p_conversation: id,
      p_title: patch.title ?? null,
      p_description: patch.description ?? null,
      p_only_admins_post: patch.onlyAdminsPost ?? null,
      p_avatar_path: patch.avatarPath ?? null,
    }),
  /** The person's own "about" line and photo. '' removes; leaving one out keeps it. */
  updateProfile: (patch: { about?: string; avatarPath?: string }) =>
    rpc<Bootstrap['profile']>('update_profile', { p_about: patch.about ?? null, p_avatar_path: patch.avatarPath ?? null }),
  setChatPrefs: (id: string, patch: { mutedUntil?: string; unmute?: boolean; pinned?: boolean; archived?: boolean; clear?: boolean }) =>
    rpc<Conversation>('set_chat_prefs', {
      p_conversation: id,
      p_muted_until: patch.mutedUntil ?? null,
      p_unmute: patch.unmute ?? false,
      p_pinned: patch.pinned ?? null,
      p_archived: patch.archived ?? null,
      p_clear: patch.clear ?? false,
    }),

  // ── work features ──
  /** Copies a message into up to 5 chats. ids = one new message id per chat (so a retry never forwards twice). */
  forward: (id: string, conversations: string[], ids: string[]) =>
    rpc<Message[]>('forward_message', { p_message: id, p_conversations: conversations, p_ids: ids }),
  starredIds: () => rpc<string[]>('starred_ids'),
  pin: (id: string, on: boolean) => rpc<Conversation>('pin_message', { p_message: id, p_on: on }),
  requestAck: (id: string, on: boolean) => rpc<Message>('request_ack', { p_message: id, p_on: on }),
  ack: (id: string) => rpc<Message>('ack_message', { p_message: id }),
  ackStatus: (id: string) => rpc<AckStatus>('ack_status', { p_message: id }),
  ackRemind: (id: string, newId: string) => rpc<Message>('ack_remind', { p_message: id, p_id: newId }),
  createPoll: (id: string, conversation: string, question: string, options: string[], multi: boolean) =>
    rpc<Message>('create_poll', { p_id: id, p_conversation: conversation, p_question: question, p_options: options, p_multi: multi }),
  votePoll: (id: string, options: number[]) => rpc<Message>('vote_poll', { p_message: id, p_options: options }),
  closePoll: (id: string) => rpc<Message>('close_poll', { p_message: id }),
  schedule: (conversation: string, body: string, sendAt: string, mentions: string[], mentionAll: boolean) =>
    rpc<Scheduled>('schedule_message', {
      p_conversation: conversation, p_body: body, p_send_at: sendAt,
      p_mentions: mentions.length ? mentions : null, p_mention_all: mentionAll,
    }),
  listScheduled: (conversation?: string) => rpc<Scheduled[]>('list_scheduled', { p_conversation: conversation ?? null }),
  cancelScheduled: (id: string) => rpc<null>('cancel_scheduled', { p_id: id }),
  /** The login id and team of a colleague, for the Hub's task screen. */
  taskPerson: (employee: string) => rpc<{ uid: string; role: string }>('task_person', { p_employee: employee }),
  linkTask: (id: string, task: string) => rpc<Message>('link_task', { p_message: id, p_task: task }),
  /** The tasks I must do and the ones I gave; everyone = every followed task (superadmin). */
  myTasks: (everyone = false) => rpc<MyTasks>('my_tasks', { p_all: everyone }),
  /** Status and due date of the tasks shown on messages. */
  taskCards: (ids: string[]) => rpc<TaskCard[]>('task_cards', { p_ids: ids }),
  /** Call right after a task was made, finished, approved or sent back: the other person is told at once. */
  taskTouch: (id: string) => rpc<Task>('task_touch', { p_task: id }),
  /** Tell the server about a problem on this device (shown to superadmins in the health panel). Never throws. */
  reportError: (kind: string, detail?: string) =>
    rpc<null>('report_error', { p_kind: kind, p_detail: detail ?? null }).then(() => undefined, () => undefined),

  // ── voice calls ──
  /** Are calls on, and is a call of mine ringing or going on? */
  callSync: () => rpc<{ enabled: boolean; ring_seconds: number; calls: Call[] }>('call_sync'),
  /** token and url are missing when the call ended at once (the other person is on another call). */
  callStart: (conversation: string) => rpc<{ call: Call; token?: string; url?: string }>('call_start', { p_conversation: conversation }),
  callAnswer: (id: string) => rpc<{ call: Call; token?: string; url?: string }>('call_answer', { p_call: id }),
  callDecline: (id: string) => rpc<Call>('call_decline', { p_call: id }),
  callEnd: (id: string) => rpc<Call>('call_end', { p_call: id }),
  callPing: (id: string) => rpc<Call>('call_ping', { p_call: id }),

  // superadmin
  adminHealth: () => rpc<Health>('admin_health'),
  adminOverview: () => rpc<AdminOverview>('admin_overview'),
  adminReminders: () => rpc<AdminReminders>('admin_reminders'),
  adminTasks: () => rpc<AdminTasks>('admin_tasks'),
  /** Do I have "Hagerstone AI", and which chat is it. */
  aiStatus: () => rpc<AiStatus>('ai_status'),
  /** Opens my AI chat; the first time, the server creates it. Returns its id. */
  aiOpen: () => rpc<string>('ai_open'),
  adminAi: () => rpc<AdminAi>('admin_ai'),
  adminAiReader: () => rpc<AdminAiReader>('admin_ai_reader'),
  /** Say whether a note the AI made from a group chat was right. */
  aiNoteMark: (id: number, status: 'right' | 'wrong' | 'new') => rpc<null>('ai_note_mark', { p_id: id, p_status: status }),
  /** Sends a sample reminder to me, so I can see how it looks. */
  reminderTest: (kind: 'punch_in' | 'punch_out') => rpc<Message>('reminder_test', { p_kind: kind }),
  setUserRole: (employee: string, role: 'superadmin' | 'admin' | 'member' | null) =>
    rpc<string>('set_user_role', { p_employee: employee, p_role: role }),
  setSetting: (key: string, value: unknown) => rpc<null>('set_setting', { p_key: key, p_value: value }),
  auditOpen: (id: string) => rpc<string>('audit_open', { p_conversation: id }),
  /** Bring the company / team / project groups in step with the Hub right now (it also runs by itself every 10 minutes). */
  syncGroupsNow: () =>
    rpc<{ groups_created?: number; people_added?: number; people_removed?: number; skipped?: string }>('sync_groups_now'),

  /** Records, with the time, that the person read the first-run notice. */
  acceptNotice: () => rpc<Bootstrap['profile']>('update_profile', { p_accept_notice: true }),

  // ── phone setup (works before chat is open for this person) ──
  setupInfo: () => rpc<{ employee_id: string; vapid_public_key: string | null }>('setup_info'),
  setupReport: (r: { device: string; platform: string; brand: string | null; installed: boolean; permission: string; subscribed: boolean; test: 'yes' | 'no' | null; problem: string | null }) =>
    rpc<null>('setup_report', {
      p_device: r.device, p_platform: r.platform, p_brand: r.brand, p_installed: r.installed,
      p_permission: r.permission, p_subscribed: r.subscribed, p_test: r.test, p_problem: r.problem,
    }),
  adminSetup: () => rpc<AdminSetup>('admin_setup'),

  // ── notifications on this device ──
  registerPush: (endpoint: string, p256dh: string, auth: string, userAgent: string) =>
    rpc<string>('register_push', { p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_user_agent: userAgent }),
  unregisterPush: (endpoint: string) => rpc<null>('unregister_push', { p_endpoint: endpoint }),
  /** Queues a test notification to all my devices; the answer is how many devices that is. */
  pushTest: () => rpc<number>('push_test'),
}

export interface AdminOverview {
  settings: Record<string, unknown>
  groups: { id: string; title: string; origin: string; created_at: string; last_message_at: string | null; messages: number; members: number }[]
  private_chats: { id: string; last_message_at: string | null; messages: number; people: string[] }[]
  audit_log: { id: number; superadmin_id: string; conversation_id: string; reason: string; granted_at: string; expires_at: string }[]
  totals: { messages: number; messages_today: number; active_today: number }
}
