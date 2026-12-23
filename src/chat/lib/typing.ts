import type { RealtimeChannel } from '@supabase/supabase-js'
import { supabase } from '../../lib/supabase'

/**
 * "typing…" for the chat that is open. A short-lived signal between the people
 * in that chat on the private channel chat:conv:<id>; the server only checks
 * membership when joining. Nothing is stored.
 *
 * One channel per chat is kept here and reused. Leaving is delayed by a moment, because
 * closing a chat and opening it again straight away (or React's development double-mount)
 * would otherwise re-join a channel that is still being closed, and it would stay dead.
 */
interface Entry {
  ch: RealtimeChannel | null
  joined: boolean
  refs: number
  timer: ReturnType<typeof setTimeout> | null
  handler: ((by: string) => void) | null
  me: string
}

const LEAVE_DELAY_MS = 2000
const entries = new Map<string, Entry>()
const closing = new Map<string, Promise<unknown>>()

function open(id: string, entry: Entry) {
  const start = () => {
    if (entries.get(id) !== entry || entry.ch) return
    const ch = supabase.channel(`chat:conv:${id}`, { config: { private: true, broadcast: { self: false } } })
    ch.on('broadcast', { event: 'typing' }, (msg) => {
      const by = (msg.payload as { by?: string } | undefined)?.by
      if (by && by !== entry.me) entry.handler?.(by)
    })
    ch.subscribe((status) => { entry.joined = status === 'SUBSCRIBED' })
    entry.ch = ch
  }
  const pending = closing.get(id)
  if (pending) void pending.then(start, start)
  else start()
}

function close(id: string, entry: Entry) {
  if (entries.get(id) === entry) entries.delete(id)
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = null
  entry.handler = null
  entry.joined = false
  const ch = entry.ch
  entry.ch = null
  if (!ch) return
  const done: Promise<unknown> = supabase.removeChannel(ch).catch(() => undefined).finally(() => {
    if (closing.get(id) === done) closing.delete(id)
  })
  closing.set(id, done)
}

export function joinTyping(conversationId: string, me: string, onTyping: (by: string) => void) {
  let found = entries.get(conversationId)
  if (!found) {
    found = { ch: null, joined: false, refs: 0, timer: null, handler: null, me }
    entries.set(conversationId, found)
    open(conversationId, found)
  }
  const entry = found
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = null
  entry.refs++
  entry.handler = onTyping
  entry.me = me

  let last = 0
  let left = false
  return {
    /** Call on every keystroke; at most one signal every 3 seconds goes out. */
    typing() {
      const now = Date.now()
      if (left || !entry.joined || !entry.ch || now - last < 3000) return
      last = now
      void entry.ch.send({ type: 'broadcast', event: 'typing', payload: { by: me } })
    },
    /** Call after a message is sent, so the first keystroke of the next message signals at once. */
    sent() {
      last = 0
    },
    leave() {
      if (left) return
      left = true
      entry.refs--
      if (entry.refs > 0) return
      entry.handler = null
      entry.timer = setTimeout(() => close(conversationId, entry), LEAVE_DELAY_MS)
    },
  }
}

/** Close every typing channel at once (sign-out). */
export function resetTyping(): void {
  for (const [id, entry] of [...entries]) close(id, entry)
}
