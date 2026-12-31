import { useSyncExternalStore } from 'react'
import type { RealtimeChannel } from '@supabase/supabase-js'
import { toast } from 'sonner'
import { supabase } from '../../lib/supabase'
import { api, type ChatError } from './api'
import { outbox } from './outbox'
import { resetTyping } from './typing'
import { abortUpload, prepareAvatar, rememberLocal, resetMedia, uploadAvatar, uploadFile, type Prepared } from './media'
import { clearNotifications, syncPush } from './push'
import { onCallEvent, startCalls, stopCalls, syncCalls } from './call'
import { onTaskEvent, refreshTasks, resetTasks } from './tasks'
import { refreshAi, resetAi } from './ai'
import { t } from '../i18n'
import {
  applyGapFill, applyIncoming, EMPTY_LIST, mergeMessages, removeMessage, replaceMessage, type MessageList,
} from './messages'
import type { Bootstrap, Call, CallMeta, Conversation, Message, OutboxItem, Person, Reaction } from '../types'

/**
 * The chat's state on this device, shared by every screen.
 *
 * The database is the truth. The live connection only tells us *that* something
 * changed, fast. Whenever the connection drops and comes back, or the app
 * returns to the screen, `resync()` asks the server what is current, so a missed
 * live event can delay an update but never lose it.
 */
export interface ChatState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  me: string | null
  boot: Bootstrap | null
  people: Record<string, Person>
  convs: Record<string, Conversation>
  lists: Record<string, MessageList>
  /** The chat currently open on screen. */
  activeId: string | null
  connection: 'connecting' | 'online' | 'offline'
  /** Bumped when a group's members or details change, so open panels reload. */
  groupVersion: Record<string, number>
  /** The messages I have starred. */
  starred: Record<string, true>
  /** Bumped when one of my scheduled messages is added, sent, cancelled or fails. */
  scheduledVersion: number
}

const INITIAL: ChatState = {
  status: 'idle', error: null, me: null, boot: null, people: {}, convs: {}, lists: {},
  activeId: null, connection: 'connecting', groupVersion: {}, starred: {}, scheduledVersion: 0,
}

const PAGE = 50
let state: ChatState = INITIAL
const listeners = new Set<() => void>()

function set(patch: Partial<ChatState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}
function subscribe(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

/**
 * Read a slice of chat state. The selector must return something that is
 * already in the state (or a primitive) and never build a new object or array,
 * otherwise React re-renders forever. Derive lists with useMemo in the component.
 */
export function useChat<T>(selector: (s: ChatState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state))
}
export function getChatState(): ChatState {
  return state
}

// ── module state that is not for rendering ───────────────────────────────────
let authUid: string | null = null
let channel: RealtimeChannel | null = null
let generation = 0 // bumped on every start/stop so late answers from an old session are dropped
/** Unsent messages by id, mirrored from the offline queue. */
const pending = new Map<string, Message>()
let incomingHandler: ((m: Message, c: Conversation) => void) | null = null
let heartbeat: ReturnType<typeof setInterval> | null = null
let hiddenAt = 0
let liveFailures = 0 // live-connection failures in a row

/** Called for a new message from someone else in a chat that is not on screen. */
export function onIncomingMessage(fn: ((m: Message, c: Conversation) => void) | null) {
  incomingHandler = fn
}

function byId<T extends { id: string }>(rows: T[]): Record<string, T> {
  const out: Record<string, T> = {}
  for (const r of rows) out[r.id] = r
  return out
}
function patchConv(c: Conversation) {
  set({ convs: { ...state.convs, [c.id]: c } })
}
function setList(id: string, list: MessageList) {
  set({ lists: { ...state.lists, [id]: list } })
}
function maxSeq(msgs: Message[]): number {
  return msgs.reduce((mx, m) => Math.max(mx, m.seq ?? 0), 0)
}
function pendingFor(id: string): Message[] {
  return [...pending.values()].filter((m) => m.conversation_id === id)
}
function isViewing(id: string): boolean {
  return state.activeId === id && document.visibilityState === 'visible' && document.hasFocus()
}

// ── start / stop ─────────────────────────────────────────────────────────────

export async function startChat(employeeId: string, authUserId: string): Promise<void> {
  if (state.me === employeeId && state.status !== 'error') return
  stopChat()
  const gen = ++generation
  authUid = authUserId
  set({ ...INITIAL, status: 'loading', me: employeeId })
  try {
    const [boot, people, convs] = await Promise.all([api.bootstrap(), api.directory(), api.listConversations()])
    if (gen !== generation) return
    for (const item of await outbox.all(employeeId)) {
      pending.set(item.id, { ...item.preview, local: item.failed ? 'failed' : 'sending', error: item.failed })
      // a photo that was still uploading when the page closed is shown again from the saved copy
      for (const f of item.files ?? []) rememberLocal(f.path, f.blob)
    }
    if (gen !== generation) return
    set({ status: 'ready', boot, people: byId(people), convs: byId(convs) })
    void connect()
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    heartbeat = setInterval(beat, 60_000)
    void api.markDelivered().catch(() => {})
    void flush()
    void syncPush(employeeId, boot.vapid_public_key)
    startCalls(employeeId)
    void refreshTasks()
    void refreshAi()
    void api.starredIds().then((ids) => {
      if (gen === generation) set({ starred: Object.fromEntries(ids.map((id) => [id, true as const])) })
    }).catch(() => {})
  } catch (e) {
    if (gen !== generation) return
    set({ status: 'error', error: (e as Error).message })
  }
}

export function stopChat(): void {
  generation++
  dropInbox()
  stopCalls()
  resetTasks()
  resetAi()
  resetTyping()
  resetMedia()
  authUid = null
  pending.clear()
  outbox.reset()
  if (heartbeat) clearInterval(heartbeat)
  heartbeat = null
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
  for (const t of readTimers.values()) clearTimeout(t)
  readTimers.clear()
  window.removeEventListener('online', onOnline)
  window.removeEventListener('offline', onOffline)
  window.removeEventListener('focus', onFocus)
  document.removeEventListener('visibilitychange', onVisibility)
  if (state !== INITIAL) set(INITIAL)
}

export function retryStart(): void {
  if (state.me && authUid && state.status === 'error') void startChat(state.me, authUid)
}

// ── live connection ──────────────────────────────────────────────────────────

const EVENTS = ['message', 'message_updated', 'message_hidden', 'reaction', 'receipt', 'read_self', 'conversation', 'scheduled', 'call', 'task'] as const

/** Leaving a channel takes a moment; re-joining the same one before it has finished leaves it dead. */
let closingInbox: Promise<unknown> | null = null

function dropInbox(): void {
  if (!channel) return
  const done: Promise<unknown> = supabase.removeChannel(channel).catch(() => undefined).finally(() => {
    if (closingInbox === done) closingInbox = null
  })
  closingInbox = done
  channel = null
}

async function connect(): Promise<void> {
  if (!authUid) return
  const gen = generation
  dropInbox()
  if (closingInbox) await closingInbox
  try {
    await supabase.realtime.setAuth() // private channels need the login token on the socket
  } catch {
    /* the socket retries with the stored session */
  }
  if (gen !== generation || !authUid) return
  const ch = supabase.channel(`chat:user:${authUid}`, { config: { private: true } })
  for (const ev of EVENTS) {
    ch.on('broadcast', { event: ev }, (msg) => {
      if (gen === generation) handleEvent(ev, (msg.payload ?? {}) as Record<string, unknown>)
    })
  }
  ch.subscribe((status) => {
    if (gen !== generation) return
    if (status === 'SUBSCRIBED') {
      liveFailures = 0
      set({ connection: 'online' })
      void resync() // picks up anything sent while we were not listening
      void syncCalls() // and a call that started ringing meanwhile
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      set({ connection: navigator.onLine ? 'connecting' : 'offline' })
      // one report when the live connection keeps failing although the internet is up
      if (status !== 'CLOSED' && navigator.onLine && ++liveFailures === 5) void api.reportError('live_connection_failing', status)
    }
  })
  channel = ch
}

function handleEvent(event: (typeof EVENTS)[number], p: Record<string, unknown>) {
  switch (event) {
    case 'message':
      onMessage(p.message as Message)
      break
    case 'message_updated':
      onMessageUpdated(p.message as Message)
      break
    case 'message_hidden': {
      const id = p.conversation_id as string
      const list = state.lists[id]
      if (list) setList(id, removeMessage(list, p.message_id as string))
      break
    }
    case 'reaction':
      onReaction(p.conversation_id as string, p.message_id as string, p.reactions as Reaction[])
      break
    case 'receipt': {
      const c = state.convs[p.conversation_id as string]
      if (c) {
        patchConv({
          ...c,
          others_read_seq: Math.max(c.others_read_seq, Number(p.others_read_seq) || 0),
          others_delivered_seq: Math.max(c.others_delivered_seq, Number(p.others_delivered_seq) || 0),
        })
      }
      break
    }
    case 'read_self': {
      // I read this chat on another device.
      const c = state.convs[p.conversation_id as string]
      const upto = Number(p.last_read_seq) || 0
      if (c && upto > c.last_read_seq) {
        if (upto >= c.last_seq) patchConv({ ...c, last_read_seq: upto, unread: 0, unread_mention: false })
        else void refreshConversation(c.id)
      }
      break
    }
    case 'conversation': {
      const id = p.conversation_id as string
      set({ groupVersion: { ...state.groupVersion, [id]: (state.groupVersion[id] ?? 0) + 1 } })
      void refreshConversation(id)
      break
    }
    case 'call':
      onCallEvent(p.call as Call)
      break
    case 'task':
      // A task was finished, approved, sent back or cancelled.
      onTaskEvent(String(p.id ?? ''))
      break
    case 'scheduled': {
      // One of my scheduled messages was just sent, or could not be.
      set({ scheduledVersion: state.scheduledVersion + 1 })
      if (p.state === 'failed') {
        toast.error(t('A scheduled message was not sent: {why}', { why: t(String(p.error ?? 'Unknown reason')) }))
      }
      break
    }
  }
}

function onMessage(m: Message) {
  const me = state.me
  if (!me || !m?.id) return
  pending.delete(m.id)

  const list = state.lists[m.conversation_id]
  if (list?.loaded) {
    const res = applyIncoming(list, m)
    if (res.gap) void fillGap(m.conversation_id)
    else if (res.list !== list) setList(m.conversation_id, res.list)
  }

  const conv = state.convs[m.conversation_id]
  if (!conv) {
    // A chat this device has not seen yet (new private chat, or just added to a group).
    void refreshConversation(m.conversation_id)
    void api.markDelivered().catch(() => {})
    return
  }
  const seq = m.seq ?? 0
  if (seq <= conv.last_seq && conv.last_message?.seq != null) {
    // Already counted (a repeat, or our own send coming back). Keep the preview fresh.
    if (conv.last_message.id === m.id) patchConv({ ...conv, last_message: m })
    return
  }
  const mine = m.sender_id === me
  // The line of a call I took part in (talked, or declined) is not news; a missed call is.
  const quietCall = m.kind === 'call' && !['missed', 'busy'].includes((m.meta as { call?: CallMeta }).call?.outcome ?? '')
  const counts = !mine && m.kind !== 'system' && !quietCall
  const viewing = isViewing(conv.id)
  patchConv({
    ...conv,
    last_seq: Math.max(conv.last_seq, seq),
    last_message: m,
    last_message_at: m.created_at,
    last_read_seq: mine ? Math.max(conv.last_read_seq, seq) : conv.last_read_seq,
    unread: counts && !viewing ? conv.unread + 1 : conv.unread,
    unread_mention: conv.unread_mention || (counts && !viewing && (m.mention_all || m.mentions.includes(me))),
  })
  if (!mine) {
    scheduleDelivered()
    if (viewing) scheduleRead(conv.id)
    else if (counts) incomingHandler?.(m, state.convs[conv.id])
  }
}

function onMessageUpdated(m: Message) {
  if (!m?.id) return
  const list = state.lists[m.conversation_id]
  if (list) setList(m.conversation_id, replaceMessage(list, m))
  const conv = state.convs[m.conversation_id]
  if (conv?.last_message?.id === m.id) patchConv({ ...conv, last_message: m })
}

function onReaction(conversationId: string, messageId: string, reactions: Reaction[]) {
  const list = state.lists[conversationId]
  if (!list) return
  const msg = list.items.find((x) => x.id === messageId)
  if (msg) setList(conversationId, replaceMessage(list, { ...msg, reactions }))
}

// ── keeping in step with the server ──────────────────────────────────────────

let resyncing: Promise<void> | null = null

/** Ask the server for the current picture. Safe to call as often as needed. */
export function resync(): Promise<void> {
  if (resyncing) return resyncing
  const gen = generation
  resyncing = (async () => {
    try {
      const convs = byId(await api.listConversations())
      if (gen !== generation) return
      const active = state.activeId
      // A just-opened private chat with nothing sent yet is not in the server's list.
      if (active && !convs[active] && state.convs[active]) convs[active] = state.convs[active]
      // Only the open chat keeps its messages; the others reload when opened, which
      // also brings in any edits and deletes that happened while we were away.
      const lists: Record<string, MessageList> = {}
      if (active && state.lists[active]?.loaded) lists[active] = state.lists[active]
      set({ convs, lists })
      if (active && lists[active]) await refreshTail(active)
      void api.markDelivered().catch(() => {})
      void flush()
      void refreshTasks()
      void refreshAi()
      maybeMarkRead(active)
    } catch {
      /* still offline: the next reconnect or return to the screen tries again */
    }
  })().finally(() => { resyncing = null })
  return resyncing
}

/** Re-read the newest page of the open chat and fold it into what is on screen. */
async function refreshTail(id: string): Promise<void> {
  const gen = generation
  const fetched = await api.getMessages(id, { limit: PAGE })
  const list = state.lists[id]
  if (gen !== generation || !list?.loaded) return
  const minFetched = fetched.reduce((mn, m) => Math.min(mn, m.seq ?? Infinity), Infinity)
  if (fetched.length === PAGE && minFetched > list.topSeq + 1) {
    // Away for so long that more than a page is missing: start again from the newest page.
    setList(id, { items: mergeMessages(fetched, pendingFor(id)), topSeq: maxSeq(fetched), hasOlder: true, loadingOlder: false, loaded: true })
  } else {
    setList(id, applyGapFill(list, fetched, 0))
  }
}

const gapFills = new Map<string, Promise<void>>()

/** Fetch everything after the last message this device is sure about. */
function fillGap(id: string): Promise<void> {
  const running = gapFills.get(id)
  if (running) return running
  const gen = generation
  const p = (async () => {
    try {
      for (let i = 0; i < 25; i++) {
        const list = state.lists[id]
        if (gen !== generation || !list?.loaded) return
        const fetched = await api.getMessages(id, { after: list.topSeq, limit: 200 })
        const now = state.lists[id]
        if (gen !== generation || !now?.loaded) return
        setList(id, applyGapFill(now, fetched, 0))
        if (fetched.length < 200) return
      }
    } catch {
      /* resync() will catch up later */
    }
  })().finally(() => { gapFills.delete(id) })
  gapFills.set(id, p)
  return p
}

async function refreshConversation(id: string): Promise<void> {
  const gen = generation
  try {
    const c = await api.getConversation(id)
    if (gen !== generation || !c) return
    const local = state.convs[id]?.last_message
    // Do not let a server answer wipe the preview of a message still being sent.
    patchConv(local?.local === 'sending' ? { ...c, last_message: local, last_message_at: local.created_at } : c)
  } catch (e) {
    if (gen !== generation) return
    if ((e as ChatError).permanent && state.convs[id]) {
      const { [id]: _gone, ...rest } = state.convs
      void _gone
      set({ convs: rest })
    }
  }
}

export async function refreshPeople(): Promise<void> {
  const gen = generation
  try {
    const people = await api.directory()
    if (gen === generation) set({ people: byId(people) })
  } catch {
    /* keep the list we have */
  }
}

function beat() {
  if (document.visibilityState !== 'visible' || state.status !== 'ready') return
  void api.markDelivered().catch(() => {}) // also records "last seen"
  if (state.connection !== 'online' && navigator.onLine) void connect()
  const active = state.activeId ? state.convs[state.activeId] : null
  if (active?.type === 'dm') void refreshPeople() // keeps "online / last seen" in the header current
}
function onOnline() {
  if (state.connection !== 'online') void connect()
  void resync()
}
function onOffline() {
  set({ connection: 'offline' })
}
function onFocus() {
  maybeMarkRead(state.activeId)
}
function onVisibility() {
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now()
    return
  }
  // Phones freeze the page in the background; after more than a moment, check with the server.
  if (hiddenAt && Date.now() - hiddenAt > 3000) {
    if (state.connection !== 'online') void connect()
    else void resync()
  }
  maybeMarkRead(state.activeId)
}

// ── opening a chat, paging ───────────────────────────────────────────────────

export async function openConversation(id: string): Promise<void> {
  const gen = generation
  set({ activeId: id })
  if (!state.convs[id]) {
    const c = await api.getConversation(id)
    if (gen !== generation) return
    patchConv(c)
  }
  if (!state.lists[id]?.loaded) {
    const msgs = await api.getMessages(id, { limit: PAGE })
    if (gen !== generation) return
    setList(id, {
      items: mergeMessages(msgs, pendingFor(id)), topSeq: maxSeq(msgs),
      hasOlder: msgs.length === PAGE, loadingOlder: false, loaded: true,
    })
    // A message may have landed between the two calls above.
    if ((state.convs[id]?.last_seq ?? 0) > maxSeq(msgs)) void fillGap(id)
  }
  maybeMarkRead(id)
}

export function closeConversation(id: string): void {
  if (state.activeId === id) set({ activeId: null })
}

/**
 * Load the page of messages before the oldest one shown.
 * `beforeShown` is called at the last moment before they are put on screen,
 * so the screen can note where things are and keep the view still.
 */
export async function loadOlder(id: string, beforeShown?: () => void): Promise<void> {
  const list = state.lists[id]
  if (!list?.loaded || !list.hasOlder || list.loadingOlder) return
  const first = list.items.find((m) => m.seq != null)
  if (!first?.seq) return
  const gen = generation
  setList(id, { ...list, loadingOlder: true })
  try {
    const older = await api.getMessages(id, { before: first.seq, limit: PAGE })
    const now = state.lists[id]
    if (gen !== generation || !now) return
    beforeShown?.()
    setList(id, { ...now, items: mergeMessages(now.items, older), hasOlder: older.length === PAGE, loadingOlder: false })
  } catch {
    const now = state.lists[id]
    if (gen === generation && now) setList(id, { ...now, loadingOlder: false })
  }
}

// ── ticks ────────────────────────────────────────────────────────────────────

let deliveredTimer: ReturnType<typeof setTimeout> | null = null
function scheduleDelivered() {
  if (deliveredTimer) return
  deliveredTimer = setTimeout(() => {
    deliveredTimer = null
    void api.markDelivered().catch(() => {})
  }, 400)
}

const readTimers = new Map<string, ReturnType<typeof setTimeout>>()
function scheduleRead(id: string) {
  if (readTimers.has(id)) return
  readTimers.set(id, setTimeout(() => {
    readTimers.delete(id)
    const conv = state.convs[id]
    if (!conv || !conv.is_member || !isViewing(id)) return
    if (conv.unread === 0 && conv.last_read_seq >= conv.last_seq) return
    const upto = conv.last_seq
    patchConv({ ...conv, unread: 0, unread_mention: false, last_read_seq: upto })
    void api.markRead(id, upto).catch(() => {}) // a failure is repaired by the next resync
    void clearNotifications(id)
  }, 300))
}
/** Mark the chat read if the person is really looking at it. */
export function maybeMarkRead(id: string | null): void {
  if (id && isViewing(id)) scheduleRead(id)
}

// ── sending ──────────────────────────────────────────────────────────────────

export interface SendOptions {
  replyTo?: Message | null
  mentions?: string[]
  mentionAll?: boolean
  forwarded?: boolean
}

/** Put one new message on screen at once and into the offline queue. */
function enqueue(me: string, item: Omit<OutboxItem, 'preview'>, r: Message | null | undefined): void {
  const preview: Message = {
    id: item.id, conversation_id: item.conversation_id, seq: null, sender_id: me, bot: null, kind: item.kind, body: item.body,
    reply_to: r ? { id: r.id, sender_id: r.sender_id, bot: r.bot, kind: r.kind, body: r.body?.slice(0, 240) ?? null, deleted: r.deleted } : null,
    forwarded: item.forwarded, mention_all: item.mention_all, mentions: item.mentions,
    attachments: item.attachments ?? [], reactions: [], meta: {}, created_at: item.created_at, edited_at: null,
    edited_by_admin: false, deleted: false, deleted_by_admin: false, local: 'sending',
  }
  pending.set(item.id, preview)
  const list = state.lists[item.conversation_id]
  if (list?.loaded) setList(item.conversation_id, { ...list, items: mergeMessages(list.items, [preview]) })
  const conv = state.convs[item.conversation_id]
  if (conv) patchConv({ ...conv, last_message: preview, last_message_at: item.created_at })
  void outbox.put(me, { ...item, preview }).then(flush)
}

export function sendText(conversationId: string, text: string, opts: SendOptions = {}): void {
  const me = state.me
  const body = text.trim()
  if (!me || !body) return
  enqueue(me, {
    id: crypto.randomUUID(), conversation_id: conversationId, kind: 'text', body, reply_to: opts.replyTo?.id ?? null,
    mentions: opts.mentions ?? [], mention_all: !!opts.mentionAll, forwarded: !!opts.forwarded,
    created_at: new Date().toISOString(),
  }, opts.replyTo)
}

/**
 * Send photos, videos or documents: one message per file, like WhatsApp.
 * The caption, the reply and the @mentions go with the first one.
 */
export function sendFiles(conversationId: string, files: Prepared[], caption: string, opts: SendOptions = {}): void {
  const me = state.me
  if (!me) return
  const body = caption.trim() || null
  const t0 = Date.now()
  files.forEach((f, i) => {
    enqueue(me, {
      id: f.messageId, conversation_id: conversationId, kind: f.kind, body: i === 0 ? body : null,
      reply_to: i === 0 ? opts.replyTo?.id ?? null : null,
      mentions: i === 0 ? opts.mentions ?? [] : [], mention_all: i === 0 && !!opts.mentionAll, forwarded: false,
      created_at: new Date(t0 + i).toISOString(),
      attachments: [f.attachment],
      files: [{ path: f.attachment.path, blob: f.blob, mime: f.attachment.mime ?? 'application/octet-stream' }],
    }, i === 0 ? opts.replyTo : null)
  })
}

/**
 * Two lanes, so a large video that is still uploading never holds back the
 * text messages typed after it.
 */
type Lane = 'text' | 'files'
const flushing: Record<Lane, boolean> = { text: false, files: false }
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retryDelay = 2000

function flush(): void {
  void flushLane('text')
  void flushLane('files')
}

/** Send everything waiting in the offline queue, oldest first, one at a time per lane. */
async function flushLane(lane: Lane): Promise<void> {
  const me = state.me
  if (!me || flushing[lane]) return
  flushing[lane] = true
  const gen = generation
  try {
    for (;;) {
      const items = (await outbox.all(me)).filter((i) => !i.failed && !!i.files?.length === (lane === 'files'))
      if (gen !== generation || items.length === 0) return
      for (let item of items) {
        try {
          if (item.files?.length) {
            for (const f of item.files) await uploadFile(item.id, f.path, f.blob, f.mime)
            if (gen !== generation) return
            if (!pending.has(item.id)) continue // cancelled while it was uploading
            // The files are on the server: drop this device's copy and never upload them twice.
            item = { ...item, files: undefined }
            await outbox.put(me, item)
          }
          const saved = await api.sendMessage(item)
          if (gen !== generation) return
          await outbox.remove(me, item.id)
          retryDelay = 2000
          onMessage(saved)
        } catch (e) {
          if (gen !== generation) return
          const err = e as ChatError
          if (err.code === 'ABORT' || !pending.has(item.id)) continue // the person cancelled it
          if (!err.permanent) {
            // Network trouble: keep the clock icon and try the whole queue again shortly.
            if (!retryTimer) {
              retryTimer = setTimeout(() => { retryTimer = null; flush() }, retryDelay)
              retryDelay = Math.min(retryDelay * 2, 30_000)
            }
            return
          }
          // The server said no (removed from the group, too long, …): show it as failed.
          await outbox.put(me, { ...item, failed: err.message })
          void api.reportError('send_refused', `${item.kind}: ${err.message}`)
          markLocal(item.conversation_id, item.id, 'failed', err.message)
        }
      }
    }
  } finally {
    flushing[lane] = false
  }
}

/** Stop a message that is still uploading or waiting, and take it off the screen. */
export async function cancelSend(m: Message): Promise<void> {
  abortUpload(m.id)
  await discardFailed(m)
}

function markLocal(conversationId: string, id: string, local: 'sending' | 'failed', error?: string) {
  const p = pending.get(id)
  if (!p) return
  const next: Message = { ...p, local, error }
  pending.set(id, next)
  const list = state.lists[conversationId]
  if (list) setList(conversationId, replaceMessage(list, next))
  const conv = state.convs[conversationId]
  if (conv?.last_message?.id === id) patchConv({ ...conv, last_message: next })
}

export async function retryFailed(m: Message): Promise<void> {
  const me = state.me
  if (!me) return
  const item = (await outbox.all(me)).find((i) => i.id === m.id)
  if (!item) return
  await outbox.put(me, { ...item, failed: undefined })
  markLocal(m.conversation_id, m.id, 'sending')
  void flush()
}

export async function discardFailed(m: Message): Promise<void> {
  const me = state.me
  if (!me) return
  await outbox.remove(me, m.id)
  pending.delete(m.id)
  const list = state.lists[m.conversation_id]
  if (list) setList(m.conversation_id, removeMessage(list, m.id))
  void refreshConversation(m.conversation_id)
}

// ── actions on existing messages (the live event confirms them for everyone) ──

export async function editMessage(m: Message, body: string, mentions: string[] | null): Promise<void> {
  onMessageUpdated(await api.editMessage(m.id, body, mentions))
}

export async function deleteMessage(m: Message, forEveryone: boolean): Promise<void> {
  const res = await api.deleteMessage(m.id, forEveryone)
  if ('hidden' in res) {
    const list = state.lists[m.conversation_id]
    if (list) setList(m.conversation_id, removeMessage(list, m.id))
    void refreshConversation(m.conversation_id)
  } else {
    onMessageUpdated(res)
  }
}

export async function reactTo(m: Message, emoji: string | null): Promise<void> {
  onReaction(m.conversation_id, m.id, await api.react(m.id, emoji))
}

async function avatarBlob(file: File): Promise<Blob> {
  const blob = await prepareAvatar(file)
  if (!blob) throw new Error('This picture cannot be used. Choose a JPG or PNG photo.')
  return blob
}

/** The person's own photo. null removes it. Files are never replaced, so every photo gets a new name. */
export async function setMyPhoto(file: File | null): Promise<void> {
  const me = state.me
  if (!me) return
  let path = ''
  if (file) {
    path = `profiles/${me}/${crypto.randomUUID()}.jpg`
    await uploadAvatar(path, await avatarBlob(file))
  }
  await api.updateProfile({ avatarPath: path })
  await refreshPeople()
}

export async function setMyAbout(about: string): Promise<void> {
  await api.updateProfile({ about })
  await refreshPeople()
}

/** A group's photo (group admins only; the server checks). null removes it. */
export async function setGroupPhoto(id: string, file: File | null): Promise<void> {
  let path = ''
  if (file) {
    path = `${id}/${crypto.randomUUID()}/group-photo.jpg`
    await uploadAvatar(path, await avatarBlob(file))
  }
  await api.updateGroup(id, { avatarPath: path })
  patchConv(await api.getConversation(id))
}

export async function setChatPrefs(id: string, patch: Parameters<typeof api.setChatPrefs>[1]): Promise<void> {
  const c = await api.setChatPrefs(id, patch)
  if (c) patchConv(c)
  if (patch.clear) {
    const list = state.lists[id]
    if (list) setList(id, { ...EMPTY_LIST, loaded: true, topSeq: list.topSeq })
  }
}

/** Opens (creating if needed) the private chat with a person and returns its id. */
export async function startDm(otherId: string): Promise<string> {
  const id = await api.startDm(otherId)
  if (!state.convs[id]) patchConv(await api.getConversation(id))
  return id
}

export async function createGroup(title: string, members: string[], description?: string): Promise<string> {
  const id = await api.createGroup(title, members, description)
  patchConv(await api.getConversation(id))
  return id
}

// ── work features ─────────────────────────────────────────────────────────────

/** The login id of the signed-in person (the Hub's task tables are keyed on it). */
export function getAuthUid(): string | null {
  return authUid
}

/** Copy a message into other chats (up to 5). */
export async function forwardMessage(m: Message, conversationIds: string[]): Promise<void> {
  const saved = await api.forward(m.id, conversationIds, conversationIds.map(() => crypto.randomUUID()))
  for (const s of saved) onMessage(s)
}

export async function toggleStar(m: Message): Promise<boolean> {
  const on = !state.starred[m.id]
  await api.star(m.id, on)
  const next = { ...state.starred }
  if (on) next[m.id] = true
  else delete next[m.id]
  set({ starred: next })
  return on
}

export async function pinMessage(m: Message, on: boolean): Promise<void> {
  const c = await api.pin(m.id, on)
  if (c) patchConv(c)
}

export async function requestAck(m: Message, on: boolean): Promise<void> {
  onMessageUpdated(await api.requestAck(m.id, on))
}

export async function ackMessage(m: Message): Promise<void> {
  onMessageUpdated(await api.ack(m.id))
}

export async function remindAck(m: Message): Promise<void> {
  onMessage(await api.ackRemind(m.id, crypto.randomUUID()))
}

export async function createPoll(conversationId: string, question: string, options: string[], multi: boolean): Promise<void> {
  onMessage(await api.createPoll(crypto.randomUUID(), conversationId, question, options, multi))
}

export async function votePoll(m: Message, options: number[]): Promise<void> {
  onMessageUpdated(await api.votePoll(m.id, options))
}

export async function closePoll(m: Message): Promise<void> {
  onMessageUpdated(await api.closePoll(m.id))
}

export async function scheduleMessage(conversationId: string, body: string, sendAt: Date, mentions: string[], mentionAll: boolean): Promise<void> {
  await api.schedule(conversationId, body, sendAt.toISOString(), mentions, mentionAll)
  set({ scheduledVersion: state.scheduledVersion + 1 })
}

export async function cancelScheduled(id: string): Promise<void> {
  await api.cancelScheduled(id)
  set({ scheduledVersion: state.scheduledVersion + 1 })
}

/** Put the "Task created" mark on the message a Hub task was made from. */
export async function linkTask(m: Message, taskId: string): Promise<void> {
  onMessageUpdated(await api.linkTask(m.id, taskId))
}

export async function acceptNotice(): Promise<void> {
  const profile = await api.acceptNotice()
  if (state.boot) set({ boot: { ...state.boot, profile } })
}

export function totalUnread(s: ChatState): number {
  let n = 0
  for (const id in s.convs) {
    const c = s.convs[id]
    if (!c.archived && !(c.muted_until && new Date(c.muted_until).getTime() > Date.now() && !c.unread_mention)) n += c.unread
  }
  return n
}
