import { useState } from 'react'
import { toast } from 'sonner'
import { BarChart3, CheckCircle2, ClipboardCheck, Copy, Forward, Info, Lock, Pencil, Pin, PinOff, Plus, Reply, RotateCw, Star, StarOff, Trash2 } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { api } from '../lib/api'
import { personName, timeShort } from '../lib/format'
import { useNow } from '../lib/hooks'
import { closePoll, deleteMessage, discardFailed, pinMessage, reactTo, requestAck, retryFailed, toggleStar, useChat } from '../lib/store'
import type { Conversation, Message, MessageInfoRow, Person } from '../types'
import { Avatar, Spinner } from './bits'
import { EmojiPanel } from './EmojiPanel'
import { t } from '../i18n'

const QUICK = ['👍', '❤️', '😂', '😮', '😢', '🙏']

type Step = 'menu' | 'delete' | 'info' | 'votes'

/** The actions for one message: react, reply, forward, star, pin, acknowledge, task, copy, edit, info, delete. */
export function MessageMenu({ msg, conv, onClose, onReply, onEdit, onForward, onTask, onAcks }: {
  msg: Message | null
  conv: Conversation | undefined
  onClose: () => void
  onReply: (m: Message) => void
  onEdit: (m: Message) => void
  onForward: (m: Message) => void
  onTask: (m: Message) => void
  onAcks: (m: Message) => void
}) {
  const me = useChat((s) => s.me) ?? ''
  const boot = useChat((s) => s.boot)
  const people = useChat((s) => s.people)
  const starred = useChat((s) => (msg ? !!s.starred[msg.id] : false))
  const [step, setStep] = useState<Step>('menu')
  const [info, setInfo] = useState<MessageInfoRow[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [moreEmoji, setMoreEmoji] = useState(false)

  const now = useNow()

  if (!msg || !boot) return null

  const mine = msg.sender_id === me
  const saved = msg.seq != null
  const live = saved && !msg.deleted
  const writable = boot.mode === 'on' && !!conv?.is_member
  const ageMin = (now - new Date(msg.created_at).getTime()) / 60_000
  const moderator = boot.role === 'superadmin' && conv?.type === 'group'
  const canEdit = live && boot.mode === 'on' && msg.kind === 'text' && ((mine && ageMin < boot.edit_window_minutes && writable) || moderator)
  const canDeleteAll = live && boot.mode === 'on' && msg.kind !== 'call' &&
    ((mine && ageMin < boot.delete_window_hours * 60 && writable) || (conv?.type === 'group' && conv.can_manage))
  const myReaction = msg.reactions.find((r) => r.by === me)?.e
  const canPost = writable && !(conv?.only_admins_post && !conv.can_manage)
  const ordinary = live && msg.kind !== 'call'
  const canForward = live && boot.mode === 'on' && ['text', 'image', 'video', 'file', 'audio'].includes(msg.kind)
  const pinned = conv?.pinned_message?.id === msg.id
  const asksAck = msg.acks != null
  // Ask to acknowledge, Make a task and Poll are for superadmins and chat admins only.
  const workTools = boot.role === 'superadmin' || boot.role === 'admin'
  const canAskAck = ordinary && boot.mode === 'on' && workTools && (writable || !!conv?.can_manage)
  const canClosePoll = live && msg.kind === 'poll' && !msg.poll?.closed && boot.mode === 'on' && ((mine && writable) || !!conv?.can_manage)

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    try {
      await fn()
      onClose()
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const openInfo = () => {
    setStep('info')
    api.messageInfo(msg.id).then(setInfo).catch((e) => {
      toast.error(t((e as Error).message))
      setStep('menu')
    })
  }

  const item = 'w-full flex items-center gap-4 px-5 py-3 text-[15px] text-[#111b21] hover:bg-[#f5f6f6] disabled:opacity-50'

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-card p-0 gap-0 max-w-xs sm:max-w-sm max-h-[94dvh] overflow-y-auto rounded-2xl">
        <DialogTitle className="sr-only">{t('Message options')}</DialogTitle>
        <DialogDescription className="sr-only">{t('Choose what to do with this message')}</DialogDescription>

        {step === 'menu' && (
          <div className="py-2 max-h-[80dvh] overflow-y-auto">
            {msg.local === 'failed' ? (
              <>
                <p className="px-5 py-2 text-sm text-red-600">{msg.error ?? t('This message was not sent.')}</p>
                <button type="button" className={item} disabled={busy} onClick={() => run(() => retryFailed(msg))}>
                  <RotateCw size={18} /> {t('Try again')}
                </button>
                <button type="button" className={item} disabled={busy} onClick={() => run(() => discardFailed(msg))}>
                  <Trash2 size={18} /> {t('Delete')}
                </button>
              </>
            ) : (
              <>
                {live && writable && (
                  <div className="flex justify-between px-4 pb-2 pt-1">
                    {QUICK.map((e) => (
                      <button
                        key={e}
                        type="button"
                        aria-label={t('React {emoji}', { emoji: e })}
                        disabled={busy}
                        onClick={() => run(() => reactTo(msg, myReaction === e ? null : e))}
                        className={`h-10 w-10 rounded-full text-2xl flex items-center justify-center hover:bg-[#f0f2f5] ${myReaction === e ? 'bg-[#d9fdd3]' : ''}`}
                      >
                        {e}
                      </button>
                    ))}
                    <button
                      type="button"
                      aria-label={t('More reactions')}
                      aria-expanded={moreEmoji}
                      disabled={busy}
                      onClick={() => setMoreEmoji((o) => !o)}
                      className={`h-10 w-10 rounded-full flex items-center justify-center text-[#54656f] hover:bg-[#f0f2f5] ${moreEmoji ? 'bg-[#f0f2f5]' : ''}`}
                    >
                      <Plus size={22} />
                    </button>
                  </div>
                )}
                {live && writable && moreEmoji && (
                  <div className="px-3 pb-2">
                    <EmojiPanel height={200} onPick={(e) => run(() => reactTo(msg, e))} />
                  </div>
                )}
                {live && writable && (
                  <button type="button" className={item} onClick={() => { onReply(msg); onClose() }}>
                    <Reply size={18} /> {t('Reply')}
                  </button>
                )}
                {canForward && (
                  <button type="button" className={item} onClick={() => { onForward(msg); onClose() }}>
                    <Forward size={18} /> {t('Forward')}
                  </button>
                )}
                {live && (
                  <button type="button" className={item} disabled={busy} onClick={() => run(async () => { await toggleStar(msg) })}>
                    {starred ? <StarOff size={18} /> : <Star size={18} />} {starred ? t('Unstar') : t('Star')}
                  </button>
                )}
                {ordinary && canPost && (
                  <button type="button" className={item} disabled={busy} onClick={() => run(() => pinMessage(msg, !pinned))}>
                    {pinned ? <PinOff size={18} /> : <Pin size={18} />} {pinned ? t('Unpin') : t('Pin')}
                  </button>
                )}
                {asksAck && live && (
                  <button type="button" className={item} onClick={() => { onAcks(msg); onClose() }}>
                    <CheckCircle2 size={18} /> {t('Who acknowledged')}
                  </button>
                )}
                {!asksAck && canAskAck && (
                  <button type="button" className={item} disabled={busy} onClick={() => run(() => requestAck(msg, true))}>
                    <CheckCircle2 size={18} /> {t('Ask to acknowledge')}
                  </button>
                )}
                {ordinary && workTools && msg.kind !== 'poll' && (
                  <button type="button" className={item} onClick={() => { onTask(msg); onClose() }}>
                    <ClipboardCheck size={18} /> {t('Make a task')}
                  </button>
                )}
                {live && msg.kind === 'poll' && (
                  <button type="button" className={item} onClick={() => setStep('votes')}>
                    <BarChart3 size={18} /> {t('See votes')}
                  </button>
                )}
                {canClosePoll && (
                  <button type="button" className={item} disabled={busy} onClick={() => run(() => closePoll(msg))}>
                    <Lock size={18} /> {t('Close poll')}
                  </button>
                )}
                {live && msg.body && (
                  <button
                    type="button"
                    className={item}
                    onClick={() => {
                      void navigator.clipboard?.writeText(msg.body ?? '').then(() => toast.success(t('Copied')))
                      onClose()
                    }}
                  >
                    <Copy size={18} /> {t('Copy')}
                  </button>
                )}
                {canEdit && (
                  <button type="button" className={item} onClick={() => { onEdit(msg); onClose() }}>
                    <Pencil size={18} /> {t('Edit')}{!mine ? t(' (as admin)') : ''}
                  </button>
                )}
                {saved && (mine || moderator) && (
                  <button type="button" className={item} onClick={openInfo}>
                    <Info size={18} /> {t('Info')}
                  </button>
                )}
                {saved && (
                  <button type="button" className={`${item} text-red-600`} onClick={() => setStep('delete')}>
                    <Trash2 size={18} /> {t('Delete')}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {step === 'delete' && (
          <div className="p-5">
            <p className="text-[15px] text-[#111b21] mb-4">{t('Delete message?')}</p>
            <div className="flex flex-col items-end gap-1">
              {canDeleteAll && (
                <button type="button" disabled={busy} className="text-[#008069] font-medium text-sm px-3 py-2 rounded-full hover:bg-[#f0f2f5]" onClick={() => run(() => deleteMessage(msg, true))}>
                  {t('Delete for everyone')}{!mine ? t(' (as admin)') : ''}
                </button>
              )}
              <button type="button" disabled={busy} className="text-[#008069] font-medium text-sm px-3 py-2 rounded-full hover:bg-[#f0f2f5]" onClick={() => run(() => deleteMessage(msg, false))}>
                {t('Delete for me')}
              </button>
              <button type="button" className="text-[#008069] font-medium text-sm px-3 py-2 rounded-full hover:bg-[#f0f2f5]" onClick={onClose}>
                {t('Cancel')}
              </button>
            </div>
          </div>
        )}

        {step === 'votes' && msg.poll && (
          <div className="max-h-[70vh] overflow-y-auto pb-2">
            <div className="px-5 pt-4 pb-2 text-[15px] font-medium text-[#111b21] break-words">{msg.body}</div>
            {msg.poll.options.map((o, i) => {
              const voters = msg.poll!.votes.filter((v) => v.o === i)
              return (
                <div key={i} className="pb-2">
                  <div className="px-5 py-1.5 text-xs font-medium uppercase tracking-wide text-[#008069] break-words">{o} ({voters.length})</div>
                  {voters.map((v) => {
                    const name = personName(people, v.by, me)
                    return (
                      <div key={v.by} className="flex items-center gap-3 px-5 py-1.5">
                        <Avatar id={v.by} name={personName(people, v.by)} size={32} />
                        <span className="flex-1 text-sm text-[#111b21] truncate">{name}</span>
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>
        )}

        {step === 'info' && (
          <div className="max-h-[70vh] overflow-y-auto">
            <div className="px-5 pt-4 pb-2 text-[15px] font-medium text-[#111b21]">{t('Message info')}</div>
            {!info && <div className="flex justify-center py-6"><Spinner /></div>}
            {info && (
              <>
                <InfoSection title={t('Read by')} rows={info.filter((r) => r.read_at)} time={(r) => r.read_at} people={people} />
                <InfoSection title={t('Delivered to')} rows={info.filter((r) => !r.read_at && r.delivered_at)} time={(r) => r.delivered_at} people={people} />
                <InfoSection title={t('Not yet delivered')} rows={info.filter((r) => !r.read_at && !r.delivered_at)} time={() => null} people={people} />
                {info.length === 0 && <p className="px-5 py-4 text-sm text-[#667781]">{t('Nobody else is in this chat.')}</p>}
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function InfoSection({ title, rows, time, people }: {
  title: string
  rows: MessageInfoRow[]
  time: (r: MessageInfoRow) => string | null
  people: Record<string, Person>
}) {
  if (rows.length === 0) return null
  return (
    <div className="pb-2">
      <div className="px-5 py-1.5 text-xs font-medium uppercase tracking-wide text-[#008069]">{title} ({rows.length})</div>
      {rows.map((r) => {
        const at = time(r)
        const name = personName(people, r.employee_id)
        return (
          <div key={r.employee_id} className="flex items-center gap-3 px-5 py-1.5">
            <Avatar id={r.employee_id} name={name} size={32} />
            <span className="flex-1 text-sm text-[#111b21] truncate">{name}</span>
            {at && <span className="text-xs text-[#667781]">{new Date(at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}, {timeShort(at)}</span>}
          </div>
        )
      })}
    </div>
  )
}
