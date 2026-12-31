import { useEffect, useSyncExternalStore } from 'react'
import { useAuth } from '../hooks/useAuth'
import { supabase } from '../lib/supabase'
import { LOCATION_ENABLED } from '../location/tracker'
import { CHAT_ENABLED } from './config'

/**
 * The lock ("only chosen people").
 *
 * Chat and Hub location are part of the Hub for everyone, but the server decides
 * per person whether they are switched on (chat.access(), see chat_02_functions.sql).
 * For a person the server says "no" to, the Hub behaves exactly as if chat did not
 * exist: no Chat button, no connection, no notices, no service worker, no location.
 *
 * In between is "setup" (chat_18_setup.sql): chat is still locked for this person, but they
 * get one page to put the app on the phone and turn on notifications before chat opens.
 *
 * The server is the real lock (every chat function refuses a locked person); this
 * file only decides what the screen shows.
 */
export interface Access {
  /** false until the server (or the remembered answer) has said something for this person */
  known: boolean
  chat: boolean
  location: boolean
  /** chat is locked, but the phone can already be made ready for it */
  setup: boolean
}

const NONE: Access = { known: false, chat: false, location: false, setup: false }
const RETRY_MS = [3_000, 15_000, 60_000]
const key = (uid: string) => `hs.access.${uid}`

let uid: string | null = null
let state: Access = NONE
let retry: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function set(next: Access): void {
  if (next.known === state.known && next.chat === state.chat && next.location === state.location && next.setup === state.setup) return
  state = next
  for (const l of listeners) l()
}

/** The last answer for this person on this device, so the Hub does not wait for the network on every page load. */
function remembered(id: string): Access {
  try {
    const v = JSON.parse(localStorage.getItem(key(id)) ?? 'null') as { chat?: unknown; location?: unknown; setup?: unknown } | null
    if (v) return { known: true, chat: v.chat === true && CHAT_ENABLED, location: v.location === true && LOCATION_ENABLED, setup: v.setup === true && CHAT_ENABLED }
  } catch { /* unreadable: ask the server */ }
  return NONE
}

async function ask(id: string, attempt: number): Promise<void> {
  const { data, error } = await supabase.schema('chat').rpc('access')
  if (uid !== id) return // signed out, or someone else signed in, while waiting
  if (error) {
    // No answer (network): keep what is remembered and try again a few times.
    if (attempt < RETRY_MS.length) retry = setTimeout(() => void ask(id, attempt + 1), RETRY_MS[attempt])
    return
  }
  const d = data as { chat?: unknown; location?: unknown; setup?: unknown } | null
  const answer = { chat: d?.chat === true, location: d?.location === true, setup: d?.setup === true }
  try { localStorage.setItem(key(id), JSON.stringify(answer)) } catch { /* private mode */ }
  set({ known: true, chat: answer.chat && CHAT_ENABLED, location: answer.location && LOCATION_ENABLED, setup: answer.setup && CHAT_ENABLED })
}

// An installed app is rarely closed, only put away. While a person is waiting for chat to open,
// ask again each time they come back to it, so chat appears without reinstalling or reloading.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && uid && state.setup) void ask(uid, RETRY_MS.length)
  })
}

function setUser(id: string | null): void {
  if (id === uid) return
  uid = id
  if (retry) clearTimeout(retry)
  retry = null
  if (!id) {
    set(NONE)
    return
  }
  set(remembered(id))
  void ask(id, 0)
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

/**
 * Is chat (and Hub location) switched on for the signed-in person?
 * Safe to use in several places: the server is asked once per sign-in.
 * With both build switches off this never talks to the server.
 */
export function useAccess(): Access {
  const { employee, status } = useAuth()
  const id = status === 'ready' ? employee?.auth_user_id ?? null : null
  useEffect(() => {
    if (!CHAT_ENABLED && !LOCATION_ENABLED) return
    if (status === 'ready') setUser(id)
    else if (status === 'anon' || status === 'no-profile') setUser(null)
  }, [status, id])
  return useSyncExternalStore(subscribe, () => state)
}
