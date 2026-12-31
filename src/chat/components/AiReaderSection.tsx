import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Check, X } from 'lucide-react'
import { t } from '../i18n'
import { api } from '../lib/api'
import type { AdminAiReader, AiNoteKind } from '../types'
import { Spinner } from './bits'

const field = 'rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-2.5 h-9 text-sm bg-white'
const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/

const KIND: Record<AiNoteKind, { label: string; tone: string }> = {
  task: { label: 'Work asked', tone: 'bg-[#e7f3ff] text-[#0b5cad]' },
  promise: { label: 'Promise', tone: 'bg-[#ece9fb] text-[#3d2fa3]' },
  task_update: { label: 'News on a task', tone: 'bg-[#e7fce3] text-[#0a6b4f]' },
  unanswered: { label: 'No answer for a day', tone: 'bg-[#fff4e5] text-[#9a5b00]' },
}
const STATE: Record<string, string> = { done: 'Says it is done', delayed: 'Says it will be late', stuck: 'Says they are stuck' }

const day = (iso: string) => new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

/**
 * Superadmin: the AI reading group chats, in silent test.
 * It notes work asked of someone, promises, news about tasks and unanswered
 * questions. Staff see nothing: the notes are shown here to the chosen
 * superadmins, who mark each one right or wrong so we can measure it.
 */
export function AiReaderSection({ superadmins, onOpenMessage }: {
  superadmins: { id: string; name: string }[]
  onOpenMessage: (conversationId: string, messageId: string) => void
}) {
  const [data, setData] = useState<AdminAiReader | null>(null)
  const [busy, setBusy] = useState(false)
  const [digestAt, setDigestAt] = useState('')
  const [showTo, setShowTo] = useState<string[]>([])
  const [only, setOnly] = useState<string[]>([])
  const [filter, setFilter] = useState<'new' | 'all'>('new')

  const apply = useCallback((d: AdminAiReader) => {
    setData(d)
    setDigestAt(d.config.digest_at ?? '')
    setShowTo(d.config.show_to ?? [])
    setOnly(d.config.only_groups ?? [])
  }, [])
  useEffect(() => {
    let alive = true
    api.adminAiReader().then((d) => { if (alive) apply(d) }).catch((e: Error) => toast.error(t(e.message)))
    return () => {
      alive = false
    }
  }, [apply])

  const run = async (work: () => Promise<unknown>, done?: string) => {
    setBusy(true)
    try {
      await work()
      if (done) toast.success(done)
      apply(await api.adminAiReader())
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  if (!data) return <div className="flex justify-center py-6"><Spinner /></div>

  const save = () => {
    if (digestAt && !TIME.test(digestAt)) {
      toast.error(t('Write each time like 10:00 or 19:30'))
      return
    }
    void run(() => api.setSetting('ai_reader', { ...data.config, digest_at: digestAt || '18:30', show_to: showTo, only_groups: only }), t('Saved'))
  }

  const c = data.counts
  const judged = c.right + c.wrong
  const stat = (label: string, value: number | string) => (
    <div key={label} className="rounded-xl bg-[#f0f2f5] p-2.5 min-w-0">
      <div className="text-xl font-semibold text-[#111b21] tabular-nums truncate">{value}</div>
      <div className="text-xs text-[#667781] break-words">{t(label)}</div>
    </div>
  )
  const notes = data.notes.filter((n) => filter === 'all' || n.status === 'new')

  return (
    <section className="space-y-3 border-t border-[#e9edef] pt-6" data-testid="ai-reader">
      <label className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
        <input
          type="checkbox"
          className="mt-1 h-4 w-4 accent-[#00a884]"
          checked={data.enabled}
          disabled={busy}
          data-testid="ai-reader-switch"
          onChange={() => {
            if (data.enabled || window.confirm(t('Let the AI read group chats? It reads new messages in groups only, never private chats. Staff get nothing from it: its notes are shown only to the people chosen below.'))) {
              void run(() => api.setSetting('ai_reader_enabled', !data.enabled), data.enabled ? t('The AI no longer reads group chats') : t('The AI now reads group chats'))
            }
          }}
        />
        <span>
          <span className="block text-sm font-medium text-[#111b21]">{t('AI reads group chats (silent test)')}</span>
          <span className="block text-xs text-[#667781]">{t('A few minutes after a group falls quiet, the AI reads the new messages and notes work asked of someone, promises, news about a task, and questions nobody answered for a day. Nothing is sent to staff. Mark each note right or wrong: that is how we find out whether it is good enough to show to people.')}</span>
        </span>
      </label>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {stat('Groups it can read', data.groups)}
        {stat('Notes to check', c.new)}
        {stat('Right so far', judged ? `${Math.round((c.right / judged) * 100)}% (${c.right}/${judged})` : '–')}
        {stat('Cost this month', `$${Number(data.month.spent_usd).toFixed(2)}`)}
      </div>

      <div className="grid sm:grid-cols-2 gap-3">
        <div>
          <span className="block text-xs font-medium text-[#008069] mb-1">{t('Who sees the notes')}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {showTo.map((id) => (
              <span key={id} className="flex items-center gap-1 rounded-full bg-[#ece9fb] text-[#3d2fa3] text-[13px] pl-2.5 pr-1 h-7">
                {superadmins.find((s) => s.id === id)?.name ?? data.show_to.find((s) => s.id === id)?.name ?? '…'}
                <button type="button" aria-label={t('Remove')} onClick={() => setShowTo(showTo.filter((x) => x !== id))} className="h-5 w-5 rounded-full hover:bg-black/10">×</button>
              </span>
            ))}
            <select
              value=""
              aria-label={t('Add a superadmin')}
              onChange={(e) => { if (e.target.value && !showTo.includes(e.target.value)) setShowTo([...showTo, e.target.value]) }}
              className={`${field} max-w-[200px]`}
            >
              <option value="">{t('Add a superadmin')}</option>
              {superadmins.filter((s) => !showTo.includes(s.id)).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
        </div>
        <label className="block">
          <span className="block text-xs font-medium text-[#008069] mb-1">{t('Daily lines about each group at')}</span>
          <input type="time" value={digestAt} onChange={(e) => setDigestAt(e.target.value)} aria-label={t('Daily lines about each group at')} className={`${field} w-full max-w-[160px]`} />
        </label>
      </div>
      <div>
        <span className="block text-xs font-medium text-[#008069] mb-1">{t('Which groups it reads')}</span>
        <div className="flex flex-wrap items-center gap-1.5" data-testid="ai-reader-groups">
          {only.length === 0 && <span className="text-sm text-[#111b21]">{t('Every group.')}</span>}
          {only.map((id) => (
            <span key={id} className="flex items-center gap-1 rounded-full bg-[#e7fce3] text-[#0a6b4f] text-[13px] pl-2.5 pr-1 h-7 max-w-full">
              <span className="truncate">{data.group_list.find((g) => g.id === id)?.title ?? '…'}</span>
              <button type="button" aria-label={t('Remove')} onClick={() => setOnly(only.filter((x) => x !== id))} className="h-5 w-5 shrink-0 rounded-full hover:bg-black/10">×</button>
            </span>
          ))}
          <select
            value=""
            aria-label={t('Read only this group')}
            onChange={(e) => { if (e.target.value && !only.includes(e.target.value)) setOnly([...only, e.target.value]) }}
            className={`${field} max-w-[220px]`}
          >
            <option value="">{t('Read only this group')}</option>
            {data.group_list.filter((g) => !only.includes(g.id)).map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
          </select>
        </div>
        <p className="mt-1 text-xs text-[#667781]">{t('To start small, choose a few groups. With none chosen, every group is read.')}</p>
      </div>
      <button type="button" disabled={busy} onClick={save} className="rounded-lg bg-[#008069] text-white text-sm font-medium h-9 px-4 disabled:opacity-50">{t('Save')}</button>

      {!data.reviewer ? (
        <p className="text-sm text-[#667781]">
          {t('The notes quote group messages, so they are shown only to: {names}.', { names: data.show_to.map((s) => s.name).join(', ') || '–' })}
        </p>
      ) : (
        <div>
          <div className="flex items-center gap-2 mb-1.5">
            <h3 className="flex-1 text-xs font-medium text-[#008069]">{t('What the AI noted')}</h3>
            {(['new', 'all'] as const).map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={`rounded-full px-3 h-7 text-[13px] ${filter === f ? 'bg-[#e7fce3] text-[#0a6b4f] font-medium' : 'bg-[#f0f2f5] text-[#54656f]'}`}
              >
                {f === 'new' ? t('To check') : t('All')}
              </button>
            ))}
          </div>
          {notes.length === 0 ? (
            <p className="text-sm text-[#667781]">{data.enabled ? t('Nothing to check right now.') : t('Nothing yet. Notes appear here once reading is switched on and people write in groups.')}</p>
          ) : (
            <ul className="rounded-lg border border-[#e9edef] divide-y divide-[#e9edef]">
              {notes.map((n) => (
                <li key={n.id} data-testid="ai-note-row" className="p-3 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`rounded-full px-2 h-[22px] flex items-center text-[11.5px] font-medium ${KIND[n.kind]?.tone ?? ''}`}>{t(KIND[n.kind]?.label ?? n.kind)}</span>
                    <span className="text-xs text-[#667781] truncate">{n.chat} · {day(n.said_at)}</span>
                    {n.status !== 'new' && (
                      <span className={`ml-auto text-xs font-medium ${n.status === 'right' ? 'text-[#0a6b4f]' : 'text-[#d92d20]'}`}>{n.status === 'right' ? t('Marked right') : t('Marked wrong')}</span>
                    )}
                  </div>
                  <p className="text-sm text-[#111b21] break-words">
                    {n.summary}
                    {n.for_name && n.kind !== 'promise' && <span className="text-[#667781]"> · {t('for {name}', { name: n.for_name })}</span>}
                    {n.due && <span className="text-[#667781]"> · {t('by {date}', { date: new Date(n.due + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) })}</span>}
                  </p>
                  {n.kind === 'task_update' && (
                    <p className="text-xs text-[#667781] break-words">{n.task_title}{n.new_state ? ` · ${t(STATE[n.new_state])}` : ''}</p>
                  )}
                  <p className="text-[13px] text-[#3b4a54] break-words rounded-lg bg-[#f0f2f5] px-2.5 py-1.5">
                    <span className="font-medium">{n.said_by}:</span> {n.said}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={n.status === 'right'}
                      onClick={() => void run(() => api.aiNoteMark(n.id, n.status === 'right' ? 'new' : 'right'))}
                      className={`flex items-center gap-1 rounded-full border px-3 h-8 text-[13px] font-medium ${n.status === 'right' ? 'bg-[#0a6b4f] border-[#0a6b4f] text-white' : 'border-[#0a6b4f] text-[#0a6b4f]'}`}
                    >
                      <Check size={15} /> {t('Right')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={n.status === 'wrong'}
                      onClick={() => void run(() => api.aiNoteMark(n.id, n.status === 'wrong' ? 'new' : 'wrong'))}
                      className={`flex items-center gap-1 rounded-full border px-3 h-8 text-[13px] font-medium ${n.status === 'wrong' ? 'bg-[#d92d20] border-[#d92d20] text-white' : 'border-[#d92d20] text-[#d92d20]'}`}
                    >
                      <X size={15} /> {t('Wrong')}
                    </button>
                    <button type="button" onClick={() => onOpenMessage(n.conversation_id, n.message_id)} className="ml-auto text-[13px] font-medium text-[#008069]">
                      {t('Open the message')}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  )
}
