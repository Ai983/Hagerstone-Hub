import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Mic } from 'lucide-react'
import { t } from '../i18n'
import { refreshAi } from '../lib/ai'
import { api } from '../lib/api'
import { personName } from '../lib/format'
import { useChat } from '../lib/store'
import type { AdminAi, AiModel } from '../types'
import { AiReaderSection } from './AiReaderSection'
import { Spinner } from './bits'

const field = 'rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-2.5 h-9 text-sm bg-white'

const MODELS: { id: AiModel; label: string }[] = [
  { id: 'claude-opus-5-6', label: 'Most careful (best for numbers)' },
  { id: 'claude-sonnet-5-6', label: 'Balanced (about half the cost)' },
  { id: 'claude-haiku-5-5', label: 'Fastest and cheapest (simple questions)' },
]

const usd = (n: number) => `$${Number(n).toFixed(Number(n) < 10 ? 2 : 0)}`

/**
 * Superadmin: "Hagerstone AI", the chat in which chosen people ask about the
 * company's data. Off until switched on here. Shows what it has cost this month
 * and the latest questions with the checks it ran, so any answer can be audited.
 */
export function AiTab({ onOpenMessage }: { onOpenMessage: (conversationId: string, messageId: string) => void }) {
  const people = useChat((s) => s.people)
  const [data, setData] = useState<AdminAi | null>(null)
  const [busy, setBusy] = useState(false)
  const [model, setModel] = useState<AiModel>('claude-opus-5-6')
  const [limit, setLimit] = useState('50')
  const [perHour, setPerHour] = useState('30')
  const [extra, setExtra] = useState<string[]>([])
  const [open, setOpen] = useState<number | null>(null)

  const apply = useCallback((d: AdminAi) => {
    setData(d)
    setModel(d.config.agent_model)
    setLimit(String(d.config.monthly_limit_usd))
    setPerHour(String(d.config.per_hour))
    setExtra(d.config.people ?? [])
  }, [])
  useEffect(() => {
    let alive = true
    api.adminAi().then((d) => { if (alive) apply(d) }).catch((e: Error) => toast.error(t(e.message)))
    return () => {
      alive = false
    }
  }, [apply])

  const run = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try {
      await work()
      toast.success(done)
      apply(await api.adminAi())
      void refreshAi()
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  if (!data) return <div className="flex justify-center py-10"><Spinner /></div>

  const save = () => {
    const l = Number(limit)
    const h = Number(perHour)
    if (!(l >= 0 && l <= 99999) || !Number.isInteger(h) || h < 1 || h > 999) {
      toast.error(t('Write the monthly limit in dollars and the questions per hour as whole numbers.'))
      return
    }
    void run(() => api.setSetting('ai', { ...data.config, agent_model: model, monthly_limit_usd: l, per_hour: h, people: extra }), t('Saved'))
  }

  const staff = Object.values(people).filter((p) => p.active).sort((a, b) => a.name.localeCompare(b.name))
  const superIds = data.superadmins.map((s) => s.id)
  const month = data.month
  const stat = (label: string, value: number | string) => (
    <div key={label} className="rounded-xl bg-[#f0f2f5] p-2.5 min-w-0">
      <div className="text-xl font-semibold text-[#111b21] tabular-nums truncate">{value}</div>
      <div className="text-xs text-[#667781] break-words">{t(label)}</div>
    </div>
  )

  return (
    <div className="p-4 sm:p-5 space-y-6" data-testid="ai-tab">
      <label className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 accent-[#00a884]"
          checked={data.enabled}
          disabled={busy}
          data-testid="ai-switch"
          onChange={() => {
            if (data.enabled || window.confirm(t('Switch Hagerstone AI on? The people listed below will see it in chat and can ask about the company data. Each question costs a little on the company AI account.'))) {
              void run(() => api.setSetting('ai_enabled', !data.enabled), data.enabled ? t('Hagerstone AI is off') : t('Hagerstone AI is on'))
            }
          }}
        />
        <span>
          <span className="block text-sm font-medium text-[#111b21]">{t('Hagerstone AI')}</span>
          <span className="block text-xs text-[#667781]">{t('A private chat where a person types or speaks a question about the company data: attendance, tasks, purchase orders, expenses, projects. The AI checks the live database for every answer. It can only read; it cannot change anything, and it cannot see chat messages, PINs or passwords.')}</span>
        </span>
      </label>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {stat('Spent this month', usd(month.spent_usd))}
        {stat('Monthly limit', usd(data.config.monthly_limit_usd))}
        {stat('Questions this month', month.questions)}
        {stat('Not answered', month.failed)}
      </div>

      <section className="space-y-3">
        <div>
          <span className="block text-xs font-medium text-[#008069] mb-1">{t('Who has it')}</span>
          <p className="text-sm text-[#3b4a54]">
            {t('All superadmins: {names}.', { names: data.superadmins.map((s) => s.name).join(', ') || '–' })}
          </p>
          {data.superadmins.some((s) => !s.in_chat) && (
            <p className="text-xs text-[#8696a0]">{t('Not in chat yet, so they cannot use it: {names}.', { names: data.superadmins.filter((s) => !s.in_chat).map((s) => s.name).join(', ') })}</p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {extra.map((id) => (
              <span key={id} className="flex items-center gap-1 rounded-full bg-[#ece9fb] text-[#3d2fa3] text-[13px] pl-2.5 pr-1 h-7">
                {personName(people, id)}
                <button type="button" aria-label={t('Remove')} onClick={() => setExtra(extra.filter((x) => x !== id))} className="h-5 w-5 rounded-full hover:bg-black/10">×</button>
              </span>
            ))}
            <select
              value=""
              aria-label={t('Add a person')}
              onChange={(e) => { if (e.target.value && !extra.includes(e.target.value)) setExtra([...extra, e.target.value]) }}
              className={`${field} max-w-[220px]`}
            >
              <option value="">{t('Add a person')}</option>
              {staff.filter((p) => !extra.includes(p.id) && !superIds.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <p className="mt-1 text-xs text-[#667781]">{t('A person added here can ask about all company data, the same as a superadmin. Add only people who may see everything.')}</p>
        </div>

        <div className="grid sm:grid-cols-3 gap-3">
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('How careful')}</span>
            <select value={model} onChange={(e) => setModel(e.target.value as AiModel)} aria-label={t('How careful')} className={`${field} w-full`}>
              {MODELS.map((m) => <option key={m.id} value={m.id}>{t(m.label)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Monthly limit (US dollars)')}</span>
            <input value={limit} onChange={(e) => setLimit(e.target.value)} inputMode="decimal" aria-label={t('Monthly limit (US dollars)')} className={`${field} w-full`} />
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Questions per person per hour')}</span>
            <input value={perHour} onChange={(e) => setPerHour(e.target.value)} inputMode="numeric" aria-label={t('Questions per person per hour')} className={`${field} w-full`} />
          </label>
        </div>
        <p className="text-xs text-[#667781]">{t('When the monthly limit is reached the AI stops answering until next month or until the limit is raised.')}</p>
        <button type="button" disabled={busy} onClick={save} className="rounded-lg bg-[#008069] text-white text-sm font-medium h-9 px-4 disabled:opacity-50">{t('Save')}</button>
      </section>

      <section>
        <h3 className="text-xs font-medium text-[#008069] mb-1.5">{t('Latest questions')}</h3>
        {data.recent.length === 0 ? (
          <p className="text-sm text-[#667781]">{t('No questions yet.')}</p>
        ) : (
          <ul className="rounded-lg border border-[#e9edef] divide-y divide-[#e9edef]">
            {data.recent.map((r) => (
              <li key={r.id} data-testid="ai-question">
                <button type="button" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)} className="w-full text-left px-3 py-2.5">
                  <span className="flex items-start gap-2">
                    {r.voice && <Mic size={14} className="mt-1 shrink-0 text-[#667781]" aria-label={t('Voice note')} />}
                    <span className="flex-1 min-w-0 text-sm text-[#111b21] break-words">{r.question || t('(voice note, not heard)')}</span>
                    <span className={`shrink-0 text-xs ${r.status === 'failed' ? 'text-[#d92d20]' : 'text-[#667781]'}`}>
                      {r.status === 'failed' ? t('Not answered') : r.status === 'running' ? t('Working…') : usd(r.cost_usd)}
                    </span>
                  </span>
                  <span className="block text-xs text-[#8696a0]">
                    {r.name} · {new Date(r.at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
                    {r.ms != null && ` · ${Math.round(r.ms / 1000)} s`}
                  </span>
                </button>
                {open === r.id && (
                  <div className="px-3 pb-3 space-y-2">
                    {r.error && <p className="text-xs text-[#d92d20] break-words">{r.error}</p>}
                    {r.answer && <p className="text-[13px] text-[#3b4a54] whitespace-pre-wrap break-words rounded-lg bg-[#f0f2f5] p-2.5">{r.answer}</p>}
                    {r.sql.filter(Boolean).length > 0 && (
                      <div>
                        <p className="text-xs font-medium text-[#667781] mb-1">{t('Checks it ran')}</p>
                        <ol className="space-y-1">
                          {r.sql.filter(Boolean).map((q, i) => (
                            <li key={i} className="text-[11.5px] leading-snug font-mono text-[#3b4a54] whitespace-pre-wrap break-words rounded bg-[#f7f8fa] border border-[#e9edef] p-2">{q}</li>
                          ))}
                        </ol>
                      </div>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <AiReaderSection superadmins={data.superadmins} onOpenMessage={onOpenMessage} />
    </div>
  )
}
