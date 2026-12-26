import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { AlertTriangle, CheckCircle2, RefreshCw } from 'lucide-react'
import { t } from '../i18n'
import { api } from '../lib/api'
import { personName } from '../lib/format'
import { formatBytes } from '../lib/media'
import { useChat } from '../lib/store'
import type { Health } from '../types'
import { Spinner } from './bits'

/** "5 min ago", measured against the server's own clock (now), not this device's. */
const ago = (iso: string | null, now: number) => {
  if (!iso) return t('never')
  const m = Math.round((now - new Date(iso).getTime()) / 60_000)
  if (m < 1) return t('just now')
  if (m < 60) return t('{n} min ago', { n: m })
  if (m < 48 * 60) return t('{n} h ago', { n: Math.round(m / 60) })
  return t('{n} days ago', { n: Math.round(m / 1440) })
}

/** What each background job does, in plain words, and how long it may be quiet before that is a worry. */
const JOBS: Record<string, { label: string; quietMin: number }> = {
  'chat-push-sweep': { label: 'Notification retries', quietMin: 5 },
  'chat-scheduled': { label: 'Scheduled messages', quietMin: 5 },
  'chat-nudge': { label: 'WhatsApp nudge check', quietMin: 10 },
  'chat-auto-groups': { label: 'Team and project groups', quietMin: 30 },
  'hub-location-purge': { label: 'Old location clean-up (daily)', quietMin: 26 * 60 },
}

/** Superadmin: is chat healthy right now? Figures come straight from the server. */
export function HealthTab() {
  const people = useChat((s) => s.people)
  // `turn` goes up on every Refresh; the figures on screen say which turn they belong to
  const [turn, setTurn] = useState(0)
  const [got, setGot] = useState<{ turn: number; data: Health } | null>(null)
  useEffect(() => {
    let alive = true
    api.adminHealth()
      .then((d) => { if (alive) setGot({ turn, data: d }) })
      .catch((e: Error) => toast.error(t(e.message)))
    return () => {
      alive = false
    }
  }, [turn])

  if (!got) return <div className="flex justify-center py-10"><Spinner /></div>
  const data = got.data
  const loading = got.turn !== turn
  const now = new Date(data.at).getTime()

  const problems: string[] = []
  if (data.push_24h.stuck > 0) problems.push(t('{n} notifications have been waiting more than 5 minutes', { n: data.push_24h.stuck }))
  if (data.scheduled.late > 0) problems.push(t('{n} scheduled messages are late', { n: data.scheduled.late }))
  for (const j of data.jobs) {
    const quiet = JOBS[j.job]?.quietMin ?? 60
    const label = t(JOBS[j.job]?.label ?? j.job)
    if (!j.active) problems.push(t('"{job}" is switched off', { job: label }))
    else if (j.failures_24h > 0) problems.push(t('"{job}" failed {n} times in the last day', { job: label, n: j.failures_24h }))
    else if (j.last_run && now - new Date(j.last_run).getTime() > quiet * 60_000) problems.push(t('"{job}" has not run since {when}', { job: label, when: ago(j.last_run, now) }))
  }
  const pushTotal = data.push_24h.sent + data.push_24h.failed
  if (pushTotal >= 20 && data.push_24h.failed / pushTotal > 0.2) problems.push(t('More than 1 in 5 notifications failed in the last day'))
  if (data.errors_24h >= 20) problems.push(t('{n} problems were reported by people\'s devices in the last day', { n: data.errors_24h }))

  if (data.disk && data.disk.used_pct >= 70) problems.push(t('The server disk is {pct}% full ({free} GB free)', { pct: Math.round(data.disk.used_pct), free: Math.round(data.disk.free_gb) }))

  const tiles: [string, string][] = [
    [t('Messages today'), data.messages_today.toLocaleString('en-IN')],
    [t('Messages, 7 days'), data.messages_7d.toLocaleString('en-IN')],
    [t('People who wrote today'), `${data.people_today} / ${data.people_total}`],
    [t('People with notifications on'), `${data.people_with_devices} / ${data.people_total}`],
    [t('Notifications sent, 24 h'), data.push_24h.sent.toLocaleString('en-IN')],
    [t('Notifications failed, 24 h'), data.push_24h.failed.toLocaleString('en-IN')],
    [t('WhatsApp nudges, 24 h'), String(data.nudges_24h.sent)],
    [t('Scheduled, waiting'), String(data.scheduled.waiting)],
    [t('Files stored'), formatBytes(data.files_bytes)],
    [t('Whole Hub database'), formatBytes(data.database_bytes)],
    ...(data.disk ? [[t('Server disk used'), t('{pct}% ({free} GB free)', { pct: Math.round(data.disk.used_pct), free: Math.round(data.disk.free_gb) })] as [string, string]] : []),
  ]

  return (
    <div className="p-5 space-y-5" data-testid="health">
      <div className={`flex items-start gap-3 rounded-xl p-3 ${problems.length ? 'bg-[#fff3c4] text-[#54400a]' : 'bg-[#d9fdd3] text-[#0b5c4b]'}`} role="status">
        {problems.length ? <AlertTriangle size={20} className="mt-0.5 shrink-0" /> : <CheckCircle2 size={20} className="mt-0.5 shrink-0" />}
        <div className="flex-1 text-sm">
          {problems.length === 0 ? t('Everything is running normally.') : (
            <ul className="list-disc pl-4 space-y-0.5">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          )}
        </div>
        <button type="button" aria-label={t('Refresh')} disabled={loading} onClick={() => setTurn(turn + 1)} className="h-8 w-8 shrink-0 rounded-full flex items-center justify-center hover:bg-black/5">
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        {tiles.map(([label, value]) => (
          <div key={label} className="rounded-xl bg-[#f0f2f5] p-3">
            <div className="text-xl font-semibold text-[#111b21] tabular-nums">{value}</div>
            <div className="text-xs text-[#667781]">{label}</div>
          </div>
        ))}
      </div>

      <section>
        <h3 className="text-sm font-medium text-[#111b21] mb-2">{t('Background jobs')}</h3>
        <div className="rounded-xl border border-[#e9edef] divide-y divide-[#e9edef]">
          {data.jobs.map((j) => (
            <div key={j.job} className="flex items-center gap-3 px-3 py-2 text-sm">
              <span className={`h-2 w-2 rounded-full shrink-0 ${!j.active || j.failures_24h > 0 ? 'bg-[#e11d48]' : 'bg-[#00a884]'}`} />
              <span className="flex-1 min-w-0 truncate text-[#111b21]">{t(JOBS[j.job]?.label ?? j.job)}</span>
              <span className="text-xs text-[#667781]">{t('last ran {when}', { when: ago(j.last_run, now) })}</span>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3 className="text-sm font-medium text-[#111b21] mb-2">{t('Problems reported by devices, last 24 hours')} ({data.errors_24h})</h3>
        {data.errors_recent.length === 0 ? (
          <p className="text-sm text-[#667781]">{t('None.')}</p>
        ) : (
          <div className="rounded-xl border border-[#e9edef] divide-y divide-[#e9edef]">
            {data.errors_recent.map((e, i) => (
              <div key={i} className="px-3 py-2">
                <div className="flex items-center gap-2 text-xs text-[#667781]">
                  <span className="font-medium text-[#111b21]">{e.kind}</span>
                  <span className="flex-1 min-w-0 truncate">{e.employee_id ? personName(people, e.employee_id) : ''}</span>
                  <span className="shrink-0">{ago(e.at, now)}</span>
                </div>
                {e.detail && <div className="text-[13px] text-[#54656f] break-words">{e.detail}</div>}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
