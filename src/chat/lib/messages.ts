import type { Message } from '../types'

/**
 * The messages of one chat as held on this device.
 *
 * `items` is ordered: saved messages by seq, then messages still waiting to be
 * sent. `topSeq` is the highest seq this device is sure it has everything up
 * to; it is tracked separately from `items` because messages a person deleted
 * "for me" leave holes in the seq numbers that are not gaps.
 */
export interface MessageList {
  items: Message[]
  topSeq: number
  hasOlder: boolean
  loadingOlder: boolean
  loaded: boolean
}

export const EMPTY_LIST: MessageList = { items: [], topSeq: 0, hasOlder: false, loadingOlder: false, loaded: false }

function order(a: Message, b: Message): number {
  if (a.seq != null && b.seq != null) return a.seq - b.seq
  if (a.seq != null) return -1 // saved messages come before unsent ones
  if (b.seq != null) return 1
  return a.created_at.localeCompare(b.created_at)
}

/** Adds or replaces messages by id and returns a correctly ordered list. */
export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return existing
  const byId = new Map<string, Message>()
  for (const m of existing) byId.set(m.id, m)
  for (const m of incoming) byId.set(m.id, m)
  return [...byId.values()].sort(order)
}

export interface IncomingResult {
  list: MessageList
  /** true = there are messages between topSeq and this one that this device has not seen. */
  gap: boolean
}

/**
 * A message arrived over the live connection (or came back from our own send).
 * Decides whether it can simply be added, replaces one we already have, or
 * reveals a gap that has to be fetched.
 */
export function applyIncoming(list: MessageList, m: Message): IncomingResult {
  if (!list.loaded) return { list, gap: false } // chat not open on this device: nothing to keep in step
  const known = list.items.some((x) => x.id === m.id)
  if (m.seq == null) return { list: { ...list, items: mergeMessages(list.items, [m]) }, gap: false }

  if (m.seq === list.topSeq + 1) {
    return { list: { ...list, items: mergeMessages(list.items, [m]), topSeq: m.seq }, gap: false }
  }
  if (m.seq <= list.topSeq) {
    // An echo of something already shown, or an edit. Only replace, never insert
    // out of order something the list never had (it may be hidden for this person).
    return { list: known ? { ...list, items: mergeMessages(list.items, [m]) } : list, gap: false }
  }
  // seq jumped ahead: show nothing yet, the caller fetches everything after topSeq.
  return { list, gap: true }
}

/** Result of asking the server for everything after topSeq. */
export function applyGapFill(list: MessageList, fetched: Message[], serverLastSeq: number): MessageList {
  const maxFetched = fetched.reduce((mx, m) => Math.max(mx, m.seq ?? 0), 0)
  return { ...list, items: mergeMessages(list.items, fetched), topSeq: Math.max(list.topSeq, maxFetched, serverLastSeq) }
}

export function replaceMessage(list: MessageList, m: Message): MessageList {
  if (!list.items.some((x) => x.id === m.id)) return list
  return { ...list, items: list.items.map((x) => (x.id === m.id ? m : x)) }
}

export function removeMessage(list: MessageList, id: string): MessageList {
  if (!list.items.some((x) => x.id === id)) return list
  return { ...list, items: list.items.filter((x) => x.id !== id) }
}
