import { useState } from 'react'
import { Link } from 'react-router-dom'
import { toast } from 'sonner'
import { BarChart3, CheckCircle2, ClipboardCheck, ExternalLink, Link as LinkIcon } from 'lucide-react'
import { t } from '../i18n'
import { firstName, personName } from '../lib/format'
import { useFileUrl } from '../lib/media'
import { ackMessage, votePoll } from '../lib/store'
import type { ActionMeta, LinkMeta, Message, Person, TaskMeta } from '../types'

// The extra parts a message can carry besides its text: a poll, a link preview,
// a bot button, a "task created" mark, a "please acknowledge" bar.

/** A poll inside a message. Tap an option to vote; tap it again to take the vote back. */
export function PollView({ msg, me, canVote }: { msg: Message; me: string; canVote: boolean }) {
  const [busy, setBusy] = useState(false)
  const poll = msg.poll
  if (!poll) return null
  const counts = poll.options.map((_, i) => poll.votes.filter((v) => v.o === i).length)
  const mine = poll.votes.filter((v) => v.by === me).map((v) => v.o)
  const voters = new Set(poll.votes.map((v) => v.by)).size
  const top = Math.max(1, ...counts)
  const open = canVote && !poll.closed && msg.seq != null

  const tap = async (i: number) => {
    if (!open || busy) return
    const next = poll.multi
      ? (mine.includes(i) ? mine.filter((x) => x !== i) : [...mine, i])
      : (mine.includes(i) ? [] : [i])
    setBusy(true)
    try {
      await votePoll(msg, next)
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="min-w-[230px] max-w-[330px]" data-testid="poll">
      <div className="flex items-start gap-1.5 text-[15px] font-medium text-[#111b21] break-words">
        <BarChart3 size={16} className="mt-0.5 shrink-0 text-[#008069]" />
        <span>{msg.body}</span>
      </div>
      <div className="text-[12px] text-[#667781] mt-0.5 mb-1.5">
        {poll.closed ? t('Poll closed') : poll.multi ? t('Choose one or more') : t('Choose one')}
      </div>
      <div className="space-y-2">
        {poll.options.map((o, i) => {
          const chosen = mine.includes(i)
          return (
            <button
              key={i}
              type="button"
              role={poll.multi ? 'checkbox' : 'radio'}
              aria-checked={chosen}
              aria-label={o}
              disabled={!open || busy}
              onClick={() => void tap(i)}
              className="block w-full text-left disabled:cursor-default"
            >
              <span className="flex items-center gap-2">
                <span className={`h-[18px] w-[18px] shrink-0 border-2 flex items-center justify-center ${poll.multi ? 'rounded' : 'rounded-full'} ${chosen ? 'bg-[#00a884] border-[#00a884]' : 'border-[#8696a0]'}`}>
                  {chosen && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                </span>
                <span className="flex-1 min-w-0 text-[14.2px] text-[#111b21] break-words">{o}</span>
                <span className="text-[13px] text-[#54656f] tabular-nums" data-testid="poll-count">{counts[i]}</span>
              </span>
              <span className="block mt-1 ml-[26px] h-1.5 rounded-full bg-black/10 overflow-hidden">
                <span className="block h-full rounded-full bg-[#00a884] transition-[width] duration-300" style={{ width: `${(counts[i] / top) * 100}%` }} />
              </span>
            </button>
          )
        })}
      </div>
      <div className="text-[12px] text-[#667781] mt-2">
        {voters === 1 ? t('1 person voted') : t('{n} people voted', { n: voters })}
      </div>
    </div>
  )
}

/** The preview card for a web link. The picture comes from our own storage, never from the site. */
export function LinkCard({ link }: { link: LinkMeta }) {
  const { url } = useFileUrl(link.image ?? '', !!link.image)
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="link-card"
      className="flex items-stretch gap-0 rounded-md bg-black/[0.06] overflow-hidden mb-1 min-w-[230px] max-w-[330px] no-underline"
    >
      <span className="h-[68px] w-[68px] shrink-0 bg-black/10 flex items-center justify-center text-[#8696a0]">
        {link.image && url ? <img src={url} alt="" className="h-full w-full object-cover" /> : <LinkIcon size={22} />}
      </span>
      <span className="flex-1 min-w-0 px-2 py-1.5 flex flex-col justify-center">
        <span className="text-[13px] font-medium text-[#111b21] leading-[17px] line-clamp-2 break-words">{link.title}</span>
        {link.description && <span className="text-[12px] text-[#667781] truncate">{link.description}</span>}
        <span className="text-[11.5px] text-[#8696a0] truncate">{link.site ?? hostOf(link.url)}</span>
      </span>
    </a>
  )
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** The button under a bot alert ("Open in Hub"). Only the server can put it there, and only for https. */
export function ActionButton({ action }: { action: ActionMeta }) {
  if (!/^https:\/\//i.test(action.url)) return null
  const inHub = hostOf(action.url) === window.location.hostname
  return (
    <a
      href={action.url}
      target={inHub ? undefined : '_blank'}
      rel="noopener noreferrer"
      className="mt-1.5 flex items-center justify-center gap-1.5 rounded-md border border-[#00a884] text-[#008069] text-[14px] font-medium h-9 px-3 no-underline hover:bg-[#00a884]/10"
    >
      {action.label} <ExternalLink size={14} />
    </a>
  )
}

/** "Task created" mark on a message that was turned into a Hub task. */
export function TaskChip({ task, people, me }: { task: TaskMeta; people: Record<string, Person>; me: string }) {
  const to = task.to ? (task.to === me ? t('you') : firstName(personName(people, task.to))) : null
  return (
    <Link
      to="/delegation/my-day"
      data-testid="task-chip"
      title={task.title}
      className="mt-1 flex items-center gap-1.5 rounded-md bg-[#fff3c4] text-[#54400a] text-[12.5px] px-2 py-1 no-underline max-w-[330px]"
    >
      <ClipboardCheck size={14} className="shrink-0" />
      <span className="truncate">{to ? t('Task created for {name}', { name: to }) : t('Task created')}</span>
    </Link>
  )
}

/**
 * "Please acknowledge": everyone except the sender taps once.
 * Tapping the count opens the list of who has and who has not.
 */
export function AckBar({ msg, me, canAck, onOpen }: {
  msg: Message
  me: string
  /** I am a current member and may acknowledge (not my own message). */
  canAck: boolean
  onOpen: (m: Message) => void
}) {
  const [busy, setBusy] = useState(false)
  const acks = msg.acks
  if (!acks) return null
  const done = acks.includes(me)
  const askedByMe = (msg.meta as { ack?: { by?: string } }).ack?.by === me
  const tap = async () => {
    setBusy(true)
    try {
      await ackMessage(msg)
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-1.5 min-w-[230px]" data-testid="ack-bar">
      <button type="button" onClick={() => onOpen(msg)} className="flex items-center gap-1.5 text-[12.5px] text-[#54656f]">
        <CheckCircle2 size={14} className="text-[#008069]" />
        <span>{t('Please acknowledge')}</span>
        <span className="text-[#8696a0]">· {t('{n} done', { n: acks.length })}</span>
      </button>
      {canAck && !askedByMe && (done ? (
        <div className="mt-1 text-[13px] font-medium text-[#008069]">{t('You acknowledged')} ✓</div>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void tap()}
          className="mt-1.5 w-full rounded-md bg-[#00a884] text-white text-[14px] font-medium h-9 disabled:opacity-50"
        >
          {t('Acknowledge')}
        </button>
      ))}
    </div>
  )
}
