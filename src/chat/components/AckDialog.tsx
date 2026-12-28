import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { BellRing } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { t } from '../i18n'
import { api } from '../lib/api'
import { personName, previewText, timeShort } from '../lib/format'
import { remindAck, requestAck, useChat } from '../lib/store'
import type { AckStatus, Message } from '../types'
import { Avatar, Spinner } from './bits'

/** Who has acknowledged a message and who has not, with "remind the rest". */
export function AckDialog({ msg, onClose }: { msg: Message; onClose: () => void }) {
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const [status, setStatus] = useState<AckStatus | null>(null)
  const [busy, setBusy] = useState(false)
  // the list is read again whenever somebody acknowledges while this is open
  const count = msg.acks?.length ?? 0

  useEffect(() => {
    let alive = true
    api.ackStatus(msg.id)
      .then((s) => { if (alive) setStatus(s) })
      .catch((e: Error) => {
        toast.error(t(e.message))
        onClose()
      })
    return () => {
      alive = false
    }
  }, [msg.id, count, onClose])

  const run = async (fn: () => Promise<void>, done: string, close = false) => {
    setBusy(true)
    try {
      await fn()
      toast.success(done)
      if (close) onClose()
      else setStatus(await api.ackStatus(msg.id))
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const row = (id: string, when: string | null) => {
    const name = personName(people, id, me)
    return (
      <div key={id} className="flex items-center gap-3 px-5 py-1.5">
        <Avatar id={id} name={personName(people, id)} size={32} />
        <span className="flex-1 text-sm text-[#111b21] truncate">{name}</span>
        {when && <span className="text-xs text-[#667781]">{new Date(when).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, {timeShort(when)}</span>}
      </div>
    )
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-card hs-green p-0 gap-0 max-w-sm max-h-[85dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Acknowledgements')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80 truncate">{previewText(msg)}</DialogDescription>
        </div>
        <div className="flex-1 overflow-y-auto py-2">
          {!status && <div className="flex justify-center py-8"><Spinner /></div>}
          {status && (
            <>
              <div className="px-5 py-1.5 text-xs font-medium uppercase tracking-wide text-[#008069]">{t('Acknowledged')} ({status.acked.length})</div>
              {status.acked.map((a) => row(a.employee_id, a.at))}
              {status.acked.length === 0 && <p className="px-5 py-1 text-sm text-[#667781]">{t('Nobody yet')}</p>}
              <div className="px-5 pt-3 pb-1.5 text-xs font-medium uppercase tracking-wide text-[#c2410c]">{t('Not yet')} ({status.pending.length})</div>
              {status.pending.map((id) => row(id, null))}
              {status.pending.length === 0 && <p className="px-5 py-1 text-sm text-[#667781]">{t('Everyone has acknowledged')}</p>}
            </>
          )}
        </div>
        {status?.can_remind && (
          <div className="flex items-center justify-between gap-2 border-t border-[#e9edef] px-4 py-3 shrink-0">
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => requestAck(msg, false), t('No longer asking for acknowledgement'), true)}
              className="text-sm text-[#54656f] px-2 h-10"
            >
              {t('Stop asking')}
            </button>
            <button
              type="button"
              disabled={busy || status.pending.length === 0}
              onClick={() => void run(() => remindAck(msg), t('Reminder sent'))}
              className="flex items-center gap-1.5 rounded-full px-5 h-10 text-sm font-medium bg-[#00a884] text-white disabled:opacity-40"
            >
              <BellRing size={16} /> {t('Remind the rest')}
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
