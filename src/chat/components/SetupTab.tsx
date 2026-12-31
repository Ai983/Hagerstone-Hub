import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, RefreshCw, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../i18n'
import { api } from '../lib/api'
import type { AdminSetup } from '../types'
import { Avatar, Spinner } from './bits'

type Person = AdminSetup['people'][number]
type Filter = 'left' | 'done' | 'all'
const REFRESH_MS = 15_000

const ready = (p: Person) => p.installed && p.notifications

/** The one thing this person still has to do, in words the superadmin can say to them. */
function nextStep(p: Person): string {
  if (!p.platform) {
    if (!p.last_sign_in_at) return 'Has never signed in to the Hub. Check the login first.'
    return p.computer ? 'Opened on a computer only. Must open the Hub on the phone.' : 'Has not opened the Hub on the phone yet.'
  }
  if (p.blocked) return 'Notifications are blocked on the phone. Allow them in the settings.'
  if (!p.installed) return 'App is not on the home screen yet.'
  if (!p.notifications) {
    if (p.problem === 'failed-brave') return 'Uses the Brave browser, which blocks notifications. Use Chrome.'
    if (p.problem === 'failed') return 'The phone could not register on this network. Try with mobile data.'
    return 'App is installed. Notifications are not on yet.'
  }
  if (p.test === 'no') return 'Says the test did not arrive. Check the battery settings.'
  return p.test === 'yes' ? 'Ready. The test arrived.' : 'Ready. Has not confirmed a test yet.'
}

function Mark({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 h-6 text-[12px] ${ok ? 'bg-[#d9fdd3] text-[#0a6b4f]' : 'bg-[#f0f2f5] text-[#667781]'}`}>
      {ok ? <Check size={13} /> : <X size={13} />} {t(label)}
    </span>
  )
}

/** Superadmin: who has the app on the phone and notifications on, and who still needs help. Updates by itself. */
export function SetupTab() {
  const [data, setData] = useState<AdminSetup | null>(null)
  const [filter, setFilter] = useState<Filter>('left')
  const [query, setQuery] = useState('')

  const load = useCallback((quiet: boolean) => api.adminSetup().then(setData, (e: Error) => { if (!quiet) toast.error(t(e.message)) }), [])
  useEffect(() => {
    void load(false)
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(true) }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [load])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (data?.people ?? []).filter((p) => {
      const done = ready(p) && p.test !== 'no'
      return (!q || p.name.toLowerCase().includes(q)) && (filter === 'all' || (filter === 'done') === done)
    })
  }, [data, filter, query])

  if (!data) return <div className="flex justify-center py-10"><Spinner /></div>
  const total = data.people.length
  const count = (f: (p: Person) => boolean) => data.people.filter(f).length
  const doneCount = count((p) => ready(p) && p.test !== 'no')
  const stat = (label: string, n: number) => (
    <div className="rounded-xl bg-[#f0f2f5] p-2.5 min-w-0">
      <div className="text-xl font-semibold tabular-nums text-[#111b21]">{n}<span className="text-sm font-normal text-[#667781]"> / {total}</span></div>
      <div className="text-xs text-[#667781] break-words">{t(label)}</div>
    </div>
  )

  return (
    <div className="p-4 sm:p-5 space-y-4" data-testid="setup-tab">
      {data.access === 'pilot' && (
        <p className="rounded-lg bg-[#fff4e5] text-[#5f4b1e] px-3 py-2 text-[13px]">{t('Phone setup is not open for staff. Open it in the Access tab.')}</p>
      )}
      <div className="grid grid-cols-3 gap-2">
        {stat('App on the phone', count((p) => p.installed))}
        {stat('Notifications on', count((p) => p.notifications))}
        {stat('Fully ready', doneCount)}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {([['left', 'Still to do', total - doneCount], ['done', 'Ready', doneCount], ['all', 'All', total]] as const).map(([key, label, n]) => (
          <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}
            className={`rounded-full px-3 h-8 text-[13px] ${filter === key ? 'bg-[#e7fce3] text-[#0a6b4f] font-medium' : 'bg-[#f0f2f5] text-[#54656f]'}`}>
            {t(label)} ({n})
          </button>
        ))}
        <button type="button" onClick={() => void load(false)} className="ml-auto inline-flex items-center gap-1.5 rounded-full px-3 h-8 text-[13px] text-[#008069] hover:bg-[#f0f2f5]"><RefreshCw size={14} /> {t('Refresh')}</button>
      </div>
      <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('Search a name')} aria-label={t('Search a name')} className="w-full rounded-lg bg-[#f0f2f5] px-3 h-9 text-sm outline-none" />
      <ul className="divide-y divide-[#f0f2f5]">
        {shown.map((p) => (
          <li key={p.id} className="flex gap-3 py-2.5" data-testid="setup-person">
            <Avatar id={p.id} name={p.name} size={36} />
            <div className="min-w-0 flex-1">
              <div className="text-sm text-[#111b21]">{p.name}{p.platform && <span className="text-xs text-[#667781]"> · {p.platform === 'ios' ? 'iPhone' : 'Android'}{p.brand ? ` (${p.brand})` : ''}</span>}</div>
              <div className="text-xs text-[#667781] break-words">{t(nextStep(p))}</div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <Mark ok={p.installed} label="App" />
                <Mark ok={p.notifications} label="Notifications" />
                <Mark ok={p.test === 'yes'} label="Test arrived" />
              </div>
            </div>
          </li>
        ))}
        {shown.length === 0 && <li className="py-4 text-sm text-[#667781]">{query ? t('No one found.') : filter === 'left' ? t('Everyone is ready.') : t('No one yet.')}</li>}
      </ul>
    </div>
  )
}
