import { useEffect, useState } from 'react'
import { api } from './api'
import { useChat } from './store'
import type { GroupMember } from '../types'

/** Members of a group; reloads by itself when someone is added, removed or promoted. */
export function useGroupMembers(id: string, enabled: boolean): GroupMember[] | null {
  const version = useChat((s) => s.groupVersion[id] ?? 0)
  const [members, setMembers] = useState<GroupMember[] | null>(null)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    api.groupInfo(id)
      .then((r) => { if (!cancelled) setMembers(r.members) })
      .catch(() => { /* keep what we have */ })
    return () => { cancelled = true }
  }, [id, enabled, version])
  return members
}

/**
 * The current time, refreshed every `everyMs`. Screens use this instead of reading the
 * clock directly, so things like "muted until" and the 15-minute edit window update by themselves.
 */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs)
    return () => clearInterval(t)
  }, [everyMs])
  return now
}

/** true on phone-sized screens, where the list and the chat are separate screens. */
export function useIsMobile(): boolean {
  const query = '(max-width: 767px)'
  const [mobile, setMobile] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const on = () => setMobile(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return mobile
}
