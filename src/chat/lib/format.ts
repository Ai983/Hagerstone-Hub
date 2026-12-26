import { differenceInCalendarDays, format as formatDate, isToday, isYesterday } from 'date-fns'
import { hi as hindiDates } from 'date-fns/locale/hi'
import { getLang, t } from '../i18n'
import type { Conversation, Message, Person, TickState, CallMeta } from '../types'

/** Day and month names in the chosen language. Clock times stay as 9:30 am in both. */
function format(d: Date, pattern: string): string {
  return formatDate(d, pattern, getLang() === 'hi' && !/[ha]/.test(pattern) ? { locale: hindiDates } : undefined)
}

export function initials(name: string | null | undefined): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

const AVATAR_COLORS = ['#00a884', '#0e7490', '#7c3aed', '#be185d', '#b45309', '#15803d', '#1d4ed8', '#c2410c', '#4d7c0f', '#a21caf']

/** Same person always gets the same colour. */
export function colorFor(id: string | null | undefined): string {
  let h = 0
  for (const ch of id ?? '') h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}

export function timeShort(iso: string): string {
  return format(new Date(iso), 'h:mm a').toLowerCase()
}

/** Time shown on the right of a chat-list row. */
export function listTime(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (isToday(d)) return timeShort(iso)
  if (isYesterday(d)) return t('Yesterday')
  if (differenceInCalendarDays(now, d) < 7) return format(d, 'EEEE')
  return format(d, 'dd/MM/yy')
}

/** The pill between days inside a chat. */
export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso)
  if (isToday(d)) return t('Today')
  if (isYesterday(d)) return t('Yesterday')
  if (differenceInCalendarDays(now, d) < 7) return format(d, 'EEEE')
  return format(d, 'd MMMM yyyy')
}

export function dayKey(iso: string): string {
  return format(new Date(iso), 'yyyy-MM-dd')
}

export function lastSeenText(iso: string | null, now = Date.now()): string {
  if (!iso) return ''
  const at = new Date(iso).getTime()
  if (now - at < 90_000) return t('online')
  const d = new Date(iso)
  if (isToday(d)) return t('last seen today at {time}', { time: timeShort(iso) })
  if (isYesterday(d)) return t('last seen yesterday at {time}', { time: timeShort(iso) })
  return t('last seen {day} at {time}', { day: format(d, 'd MMM'), time: timeShort(iso) })
}

/**
 * Ticks for one of my own messages.
 *   sending   clock, still only on this device
 *   sent      one grey tick, saved on the server
 *   delivered two grey ticks, reached every other member's device
 *   read      two blue ticks, read by every other member
 */
export function tickState(msg: Message, conv: Conversation | undefined): TickState {
  if (msg.local === 'failed') return 'failed'
  if (msg.local === 'sending' || msg.seq == null) return 'sending'
  if (!conv) return 'sent'
  // Nobody else in the chat (message yourself): it is as read as it will get.
  if (conv.member_count <= 1) return 'read'
  if (msg.seq <= conv.others_read_seq) return 'read'
  if (msg.seq <= conv.others_delivered_seq) return 'delivered'
  return 'sent'
}

export function personName(people: Record<string, Person>, id: string | null | undefined, me?: string): string {
  if (!id) return 'Hagerstone'
  if (me && id === me) return t('You')
  return people[id]?.name ?? t('Former employee')
}

export function firstName(name: string): string {
  return name.split(/\s+/)[0] ?? name
}

export function conversationTitle(conv: Conversation, people: Record<string, Person>, me: string): string {
  if (conv.type === 'group') return conv.title ?? t('Group')
  if (conv.other_id === me) return `${people[me]?.name ?? t('Me')} (${t('You')})`
  return people[conv.other_id ?? '']?.name ?? t('Former employee')
}

/** Text for grey centre notices such as "Ravi added Meena". */
export function systemText(msg: Message, people: Record<string, Person>, me: string): string {
  const meta = msg.meta as { event?: string; actor_id?: string; target_ids?: string[]; title?: string; kind?: string }
  const actor = personName(people, meta.actor_id, me)
  if (meta.event === 'message_pinned') return t('{actor} pinned a message', { actor })
  if (meta.event === 'message_unpinned') return t('{actor} unpinned a message', { actor })
  const targets = (meta.target_ids ?? []).map((id) => (id === me ? t('you') : personName(people, id)))
  const list = targets.length <= 3 ? targets.join(', ') : t('{names} and {n} others', { names: targets.slice(0, 2).join(', '), n: targets.length - 2 })
  switch (meta.event) {
    case 'group_created':
      return t('{actor} created group "{title}"', { actor, title: meta.title ?? '' })
    case 'members_added':
      return t('{actor} added {list}', { actor, list })
    case 'member_removed':
      return t('{actor} removed {list}', { actor, list })
    case 'member_left':
      return t('{actor} left', { actor })
    case 'title_changed':
      return t('{actor} changed the group name to "{title}"', { actor, title: meta.title ?? '' })
    case 'auto_created':
      if (meta.kind === 'company') return t('Company announcements. Everyone at Hagerstone is here.')
      if (meta.kind === 'team') return t('Team group. Members are kept up to date from the Hub.')
      return t('Project group. An admin adds the project team.')
    default:
      return t('Group updated')
  }
}

const KIND_LABEL: Record<string, string> = { image: 'Photo', video: 'Video', file: 'Document', audio: 'Voice message', poll: 'Poll', call: 'Call' }

/** A call's length as 2:05, or 1:02:05. */
export function callLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const two = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`
}

/** The words for a finished call: what it was, and a short detail (its length, "No answer", …). */
export function callWords(call: CallMeta | undefined, mine: boolean): { title: string; detail: string; missed: boolean } {
  const outcome = call?.outcome ?? 'completed'
  const missed = !mine && (outcome === 'missed' || outcome === 'busy')
  const detail =
    outcome === 'completed' ? callLength(call?.seconds ?? 0)
    : outcome === 'declined' ? t('Declined')
    : !mine ? ''
    : outcome === 'busy' ? t('On another call') : t('No answer')
  return { title: missed ? t('Missed voice call') : t('Voice call'), detail, missed }
}

/** One-line preview for the chat list and for reply boxes. `me` lets a call read right for the person who made it. */
export function previewText(
  msg: { kind: string; body: string | null; deleted?: boolean; meta?: Record<string, unknown>; sender_id?: string | null },
  me?: string,
): string {
  if (msg.deleted) return t('This message was deleted')
  if (msg.kind === 'call') {
    const w = callWords(msg.meta?.call as CallMeta | undefined, !!me && msg.sender_id === me)
    return w.detail ? `${w.title} · ${w.detail}` : w.title
  }
  // the reminder line is written by the server in English; show it in the reader's language
  if (msg.meta?.ack_reminder) return t('Reminder: please acknowledge the message above.')
  if (msg.kind === 'text') return msg.body ?? ''
  const label = t(KIND_LABEL[msg.kind] ?? 'Message')
  return msg.body ? `${label}: ${msg.body}` : label
}

// ── @mentions ────────────────────────────────────────────────────────────────

export interface MentionCandidate {
  id: string
  name: string
}

/** If the caret sits right after "@word", returns that word and where the "@" is. */
export function mentionQueryAt(text: string, caret: number): { query: string; start: number } | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && !/\s/.test(before[at - 1])) return null // an email address, not a mention
  const query = before.slice(at + 1)
  if (query.length > 30 || /[\n@]/.test(query)) return null
  return { query, start: at }
}

/** Which of the picked people are still named in the final text, and whether "@all" is. */
export function extractMentions(text: string, picked: MentionCandidate[]): { ids: string[]; all: boolean } {
  const ids = picked.filter((p) => text.includes('@' + p.name)).map((p) => p.id)
  const all = /(^|\s)@all\b/i.test(text)
  return { ids: [...new Set(ids)], all }
}

export interface TextPart {
  text: string
  kind: 'text' | 'mention' | 'link'
}

const URL_RE = /https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g

/** Splits a message body into plain text, highlighted @mentions and links. */
export function splitBody(body: string, mentionNames: string[], mentionAll: boolean): TextPart[] {
  const tokens: { start: number; end: number; kind: 'mention' | 'link' }[] = []
  const names = [...mentionNames].sort((a, b) => b.length - a.length)
  for (const name of names) {
    const needle = '@' + name
    let from = 0
    for (;;) {
      const i = body.indexOf(needle, from)
      if (i < 0) break
      tokens.push({ start: i, end: i + needle.length, kind: 'mention' })
      from = i + needle.length
    }
  }
  if (mentionAll) {
    for (const m of body.matchAll(/(^|\s)(@all)\b/gi)) {
      const start = (m.index ?? 0) + m[1].length
      tokens.push({ start, end: start + m[2].length, kind: 'mention' })
    }
  }
  for (const m of body.matchAll(URL_RE)) {
    tokens.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, kind: 'link' })
  }
  tokens.sort((a, b) => a.start - b.start)

  const parts: TextPart[] = []
  let pos = 0
  for (const t of tokens) {
    if (t.start < pos) continue // overlaps something already taken
    if (t.start > pos) parts.push({ text: body.slice(pos, t.start), kind: 'text' })
    parts.push({ text: body.slice(t.start, t.end), kind: t.kind })
    pos = t.end
  }
  if (pos < body.length) parts.push({ text: body.slice(pos), kind: 'text' })
  return parts
}
