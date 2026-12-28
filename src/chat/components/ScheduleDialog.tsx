import { useState } from 'react'
import { toast } from 'sonner'
import { AlertCircle, Clock, Trash2 } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { t } from '../i18n'
import { useNow } from '../lib/hooks'
import { quickTimes, toLocalInput, whenText } from '../lib/schedule'
import { cancelScheduled, scheduleMessage } from '../lib/store'
import type { Scheduled } from '../types'
import { Spinner } from './bits'

/** Write now, send later. */
export function ScheduleDialog({ conversationId, title, initialText, mentions, mentionAll, onClose, onScheduled }: {
  conversationId: string
  title: string
  initialText: string
  mentions: string[]
  mentionAll: boolean
  onClose: () => void
  onScheduled: () => void
}) {
  const [text, setText] = useState(initialText)
  const [opened] = useState(() => new Date())
  const now = useNow(15_000)
  const [when, setWhen] = useState(() => toLocalInput(quickTimes(opened)[0].at))
  const [busy, setBusy] = useState(false)
  const at = new Date(when)
  const valid = !Number.isNaN(at.getTime()) && at.getTime() > now + 60_000
  const ready = text.trim().length > 0 && valid && !busy

  const save = async () => {
    if (!ready) return
    setBusy(true)
    try {
      // @mentions picked while typing only count if the text was not changed here
      const same = text.trim() === initialText.trim()
      await scheduleMessage(conversationId, text.trim(), at, same ? mentions : [], same && mentionAll)
      toast.success(t('Scheduled for {when}', { when: whenText(at.toISOString()) }))
      onScheduled()
      onClose()
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Schedule message')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80 truncate">{t('To {name}', { name: title })}</DialogDescription>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <textarea
            value={text}
            rows={4}
            autoFocus
            onChange={(e) => setText(e.target.value)}
            placeholder={t('Type a message')}
            aria-label={t('Message')}
            className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 py-2 text-[15px] resize-none"
          />
          <div>
            <span className="block text-sm font-medium text-[#008069] mb-2">{t('Send at')}</span>
            <div className="flex flex-wrap gap-2 mb-3">
              {quickTimes(opened).map((q) => {
                const v = toLocalInput(q.at)
                return (
                  <button
                    key={q.label}
                    type="button"
                    onClick={() => setWhen(v)}
                    className={`rounded-full px-3 h-8 text-[13px] border ${when === v ? 'bg-[#d9fdd3] border-[#00a884] text-[#008069]' : 'border-[#d1d7db] text-[#54656f]'}`}
                  >
                    {t(q.label)}
                  </button>
                )
              })}
            </div>
            <input
              type="datetime-local"
              value={when}
              min={toLocalInput(new Date(now + 2 * 60_000))}
              onChange={(e) => setWhen(e.target.value)}
              aria-label={t('Date and time')}
              className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 h-10 text-[15px]"
            />
            {!valid && <p className="mt-1 text-xs text-red-600">{t('Choose a time at least a minute from now')}</p>}
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-[#e9edef] px-4 py-3 shrink-0">
          <button type="button" onClick={onClose} className="rounded-full px-5 h-10 text-sm font-medium text-[#008069] hover:bg-[#f0f2f5]">{t('Cancel')}</button>
          <button type="button" disabled={!ready} onClick={() => void save()} className="flex items-center gap-1.5 rounded-full px-6 h-10 text-sm font-medium bg-[#00a884] text-white disabled:opacity-40">
            <Clock size={16} /> {t('Schedule')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

export function ScheduledList({ rows, onClose }: { rows: Scheduled[] | null; onClose: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const remove = async (s: Scheduled) => {
    setBusy(s.id)
    try {
      await cancelScheduled(s.id)
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-card hs-green p-0 gap-0 max-w-md max-h-[85dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Scheduled messages')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80">{t('Only you can see these until they are sent')}</DialogDescription>
        </div>
        <div className="flex-1 overflow-y-auto">
          {!rows && <div className="flex justify-center py-8"><Spinner /></div>}
          {rows?.length === 0 && <p className="px-5 py-8 text-center text-sm text-[#667781]">{t('Nothing is scheduled')}</p>}
          {rows?.map((s) => (
            <div key={s.id} className="flex items-start gap-3 px-4 py-3 border-b border-[#f0f2f5]" data-testid="scheduled-row">
              {s.state === 'failed' ? <AlertCircle size={18} className="mt-0.5 shrink-0 text-red-600" /> : <Clock size={18} className="mt-0.5 shrink-0 text-[#008069]" />}
              <div className="flex-1 min-w-0">
                <div className={`text-[13px] font-medium ${s.state === 'failed' ? 'text-red-600' : 'text-[#008069]'}`}>
                  {s.state === 'failed' ? t('Not sent: {why}', { why: t(s.error ?? 'Unknown reason') }) : whenText(s.send_at)}
                </div>
                <div className="text-[14px] text-[#111b21] whitespace-pre-wrap break-words line-clamp-4">{s.body}</div>
              </div>
              <button
                type="button"
                aria-label={s.state === 'failed' ? t('Remove') : t('Cancel scheduled message')}
                disabled={busy === s.id}
                onClick={() => void remove(s)}
                className="h-9 w-9 shrink-0 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5 disabled:opacity-40"
              >
                <Trash2 size={17} />
              </button>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
