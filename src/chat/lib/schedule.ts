import { useEffect, useState } from 'react'
import { api } from './api'
import { useChat } from './store'
import { getLang } from '../i18n'
import type { Scheduled } from '../types'

/** "2026-12-24T09:00" in the device's own time zone, for a date-and-time box. */
export function toLocalInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

export function whenText(iso: string): string {
  const d = new Date(iso)
  // the day in the chosen language; the clock time stays as 9:30 am in both
  const day = d.toLocaleDateString(getLang() === 'hi' ? 'hi-IN' : 'en-IN', { weekday: 'short', day: 'numeric', month: 'short' })
  return `${day}, ${d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true })}`
}

/** Ready-made times: later today, tomorrow morning, Monday morning. */
export function quickTimes(now: Date): { label: string; at: Date }[] {
  const at = (days: number, h: number, m = 0) => {
    const d = new Date(now)
    d.setDate(d.getDate() + days)
    d.setHours(h, m, 0, 0)
    return d
  }
  const out: { label: string; at: Date }[] = [{ label: 'In 1 hour', at: new Date(now.getTime() + 60 * 60_000) }]
  if (now.getHours() < 17) out.push({ label: 'Today 6:00 pm', at: at(0, 18) })
  out.push({ label: 'Tomorrow 9:30 am', at: at(1, 9, 30) })
  const toMonday = (8 - now.getDay()) % 7 || 7
  if (toMonday > 1) out.push({ label: 'Monday 9:30 am', at: at(toMonday, 9, 30) })
  return out
}

/** My messages waiting to be sent in this chat (and any that failed in the last week). */
export function useScheduled(conversationId: string): Scheduled[] {
  const version = useChat((s) => s.scheduledVersion)
  const [rows, setRows] = useState<{ id: string; rows: Scheduled[] }>({ id: conversationId, rows: [] })
  useEffect(() => {
    let alive = true
    api.listScheduled(conversationId)
      .then((r) => { if (alive) setRows({ id: conversationId, rows: r }) })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [conversationId, version])
  return rows.id === conversationId ? rows.rows : []
}
