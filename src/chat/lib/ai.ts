import { useSyncExternalStore } from 'react'
import { api } from './api'
import type { AiStatus, Conversation } from '../types'

/**
 * "Hagerstone AI": a private chat in which a person asks about the company's data
 * and the server answers from a live check of the database.
 *
 * It is a bot chat the person may write in. The alerts chat ("Hagerstone Bot") is
 * a bot chat too, but only the bot writes there.
 */
export const isAiChat = (conv: Pick<Conversation, 'origin' | 'only_admins_post'> | null | undefined) =>
  !!conv && conv.origin === 'bot' && !conv.only_admins_post

/** How long after a question the "checking the data" line stays up, at most. */
export const AI_WAIT_MS = 5 * 60_000

const OFF: AiStatus = { allowed: false, conversation_id: null }
let state: AiStatus = OFF
let generation = 0
const listeners = new Set<() => void>()

function set(next: AiStatus) {
  state = next
  listeners.forEach((l) => l())
}
function subscribe(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

export function useAi(): AiStatus {
  return useSyncExternalStore(subscribe, () => state)
}

/** Ask the server again whether I have the AI. Never throws: no answer means "no". */
export function refreshAi(): Promise<void> {
  const gen = generation
  return api.aiStatus().then(
    (s) => { if (gen === generation) set(s) },
    () => undefined,
  )
}

/** Open my AI chat (the first time, the server creates it). Returns the chat's id. */
export async function openAi(): Promise<string> {
  const id = await api.aiOpen()
  set({ allowed: true, conversation_id: id })
  return id
}

export function resetAi() {
  generation++
  set(OFF)
}
