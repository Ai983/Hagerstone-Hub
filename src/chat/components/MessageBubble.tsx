import { memo, useRef } from 'react'
import { Ban, ChevronDown, Forward, Phone, PhoneMissed, Star } from 'lucide-react'
import { callWords, colorFor, personName, previewText, splitBody, systemText, tickState, timeShort } from '../lib/format'
import type { ActionMeta, AiMeta, CallMeta, Conversation, LinkMeta, Message, Person, TaskMeta } from '../types'
import { AudioAttachment, FileAttachment, VisualAttachment } from './Attachments'
import { Ticks } from './bits'
import { AckBar, ActionButton, AiNote, LinkCard, PollView, TaskChip } from './MessageExtras'
import { t } from '../i18n'

const LONG_PRESS_MS = 450

/**
 * One message. Tapping and holding (phone) or right-clicking / the small arrow
 * (computer) opens the actions for it.
 */
export const MessageBubble = memo(function MessageBubble({ msg, conv, people, me, showName, tail, starred, onMenu, onJump, onOpenMedia, onAcks }: {
  msg: Message
  conv: Conversation | undefined
  people: Record<string, Person>
  me: string
  /** Show the sender's name on top (first of a run, in a group). */
  showName: boolean
  /** First of a run from this sender: gets the pointed corner and extra space above. */
  tail: boolean
  /** I have starred this message. */
  starred?: boolean
  onMenu: (m: Message) => void
  onJump: (id: string) => void
  /** Open a photo or video full screen. */
  onOpenMedia: (path: string) => void
  /** Open the list of who has acknowledged. */
  onAcks: (m: Message) => void
}) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startPress = () => {
    cancelPress()
    timer.current = setTimeout(() => {
      timer.current = null
      navigator.vibrate?.(15)
      onMenu(msg)
    }, LONG_PRESS_MS)
  }
  const cancelPress = () => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }

  if (msg.kind === 'system') {
    return (
      <div className="flex justify-center px-4 py-1">
        <span className="bg-white/90 text-[#54656f] text-[12.5px] rounded-lg px-3 py-1 shadow-sm text-center max-w-[85%]">
          {systemText(msg, people, me)}
        </span>
      </div>
    )
  }

  const mine = msg.sender_id === me
  const senderName = msg.bot ?? personName(people, msg.sender_id)
  const mentionNames = msg.mentions.map((id) => people[id]?.name).filter((n): n is string => !!n)
  const grouped = new Map<string, number>()
  for (const r of msg.reactions) grouped.set(r.e, (grouped.get(r.e) ?? 0) + 1)
  const att = msg.deleted ? undefined : msg.attachments[0]
  const visual = !!att && (msg.kind === 'image' || msg.kind === 'video')
  /** A photo or video with no caption: the time is drawn on the picture itself. */
  const onPicture = visual && !msg.body
  const meta = (msg.deleted ? {} : msg.meta) as { link?: LinkMeta; action?: ActionMeta; task?: TaskMeta; ack_reminder?: boolean; ai?: AiMeta }
  // an answer from Hagerstone AI that came from live checks of the data
  const aiChecked = !!msg.bot && !!meta.ai && (meta.ai.checks ?? 0) > 0 && !meta.ai.failed
  const isMember = !!conv?.is_member

  return (
    <div className={`flex px-[4%] md:px-[6%] ${mine ? 'justify-end' : 'justify-start'} ${tail ? 'pt-2' : 'pt-0.5'}`}>
      <div
        data-testid="chat-message"
        data-mine={mine ? 'yes' : 'no'}
        className={`group relative max-w-[85%] md:max-w-[65%] rounded-lg shadow-[0_1px_0.5px_rgba(11,20,26,0.13)] select-text${visual ? ' p-[3px]' : ' px-2 pt-1.5 pb-1'}
          ${mine ? 'bg-[#d9fdd3]' : 'bg-white'}
          ${tail ? (mine ? 'rounded-tr-none' : 'rounded-tl-none') : ''}
          ${msg.reactions.length ? 'mb-4' : ''}`}
        onContextMenu={(e) => { e.preventDefault(); onMenu(msg) }}
        onTouchStart={startPress}
        onTouchEnd={cancelPress}
        onTouchMove={cancelPress}
        onTouchCancel={cancelPress}
      >
        <button
          type="button"
          aria-label={t('Message options')}
          onClick={() => onMenu(msg)}
          className={`absolute top-0.5 right-0.5 h-6 w-6 rounded-full items-center justify-center text-[#8696a0] hidden md:group-hover:flex focus:flex
            ${mine ? 'bg-[#d9fdd3]' : 'bg-white'}`}
        >
          <ChevronDown size={18} />
        </button>

        {showName && !mine && (
          <div className={`text-[13px] font-medium leading-5 truncate ${visual ? 'px-1.5 pt-0.5' : ''}`} style={{ color: colorFor(msg.sender_id) }}>
            {senderName}
          </div>
        )}

        {msg.forwarded && !msg.deleted && (
          <div className={`flex items-center gap-1 text-[12px] italic text-[#667781] ${visual ? 'px-1.5' : ''}`}>
            <Forward size={13} /> {t('Forwarded')}
          </div>
        )}

        {msg.reply_to && (
          <button
            type="button"
            onClick={() => onJump(msg.reply_to!.id)}
            className="block w-full text-left rounded-md bg-black/5 border-l-4 px-2 py-1 mb-1"
            style={{ borderColor: colorFor(msg.reply_to.sender_id) }}
          >
            <div className="text-[13px] font-medium truncate" style={{ color: colorFor(msg.reply_to.sender_id) }}>
              {msg.reply_to.bot ?? personName(people, msg.reply_to.sender_id, me)}
            </div>
            <div className="text-[13px] text-[#667781] line-clamp-2 break-words">{previewText(msg.reply_to, me)}</div>
          </button>
        )}

        {msg.deleted ? (
          <span className="flex items-center gap-1.5 text-[14px] italic text-[#667781] pr-16">
            <Ban size={14} />
            {msg.deleted_by_admin ? t('This message was deleted by an admin') : mine ? t('You deleted this message') : t('This message was deleted')}
          </span>
        ) : (
          <>
          {att && visual && <VisualAttachment msg={msg} att={att} onOpen={onOpenMedia} />}
          {att && msg.kind === 'file' && <FileAttachment msg={msg} att={att} mine={mine} />}
          {att && msg.kind === 'audio' && <AudioAttachment msg={msg} att={att} />}
          {/* a document or a sound with no caption still needs a line for the time */}
          {att && !visual && !msg.body && <span className="block h-4" />}
          {msg.kind === 'poll' && <PollView msg={msg} me={me} canVote={isMember} />}
          {msg.kind === 'call' && <CallLine call={(msg.meta as { call?: CallMeta }).call} mine={mine} />}
          {meta.link && msg.kind === 'text' && <LinkCard link={meta.link} />}
          {!!msg.body && msg.kind !== 'poll' && msg.kind !== 'call' && (
          <span
            className={`text-[14.2px] leading-[19px] text-[#111b21] whitespace-pre-wrap break-words [overflow-wrap:anywhere] ${visual ? 'block px-1.5 pt-1 pb-0.5' : att ? 'block pt-1' : ''}`}
            style={visual ? { maxWidth: 'min(330px, 68vw)' } : undefined}
          >
            {/* the reminder line is written by the server in English; show it in the reader's language */}
            {splitBody((msg.meta as { ack_reminder?: boolean }).ack_reminder ? t('Reminder: please acknowledge the message above.') : msg.body ?? '', mentionNames, msg.mention_all).map((p, i) =>
              p.kind === 'mention' ? (
                <span key={i} className="text-[#027eb5] font-medium">{p.text}</span>
              ) : p.kind === 'link' ? (
                <a key={i} href={p.text} target="_blank" rel="noopener noreferrer" className="text-[#027eb5] underline">{p.text}</a>
              ) : (
                <span key={i}>{p.text}</span>
              ),
            )}
            {/* invisible spacer so the time never sits on top of the last line of text */}
            <span className="inline-block h-0" style={{ width: mine ? (msg.edited_at ? 108 : 72) : msg.edited_at ? 90 : 54 }} />
          </span>
          )}
          {meta.action && !!msg.bot && <ActionButton action={meta.action} />}
          {meta.task && <TaskChip task={meta.task} people={people} me={me} />}
          {aiChecked && <AiNote checks={meta.ai?.checks ?? 0} />}
          {msg.acks != null && <AckBar msg={msg} me={me} canAck={isMember && !mine} onOpen={onAcks} />}
          {/* these sit below the text, so the time needs a line of its own */}
          {(msg.kind === 'poll' || msg.kind === 'call' || (meta.action && !!msg.bot) || meta.task || aiChecked || msg.acks != null) && <span className="block h-4" />}
          </>
        )}

        {/* Time and ticks sit in the bottom-right corner; the spacer above keeps the text clear of them. */}
        <span
          className={`absolute flex items-center gap-1 text-[11px] leading-[15px] whitespace-nowrap ${
            onPicture ? 'bottom-[7px] right-[8px] rounded-full bg-black/40 px-1.5 py-px text-white' : 'bottom-[3px] right-2 text-[#667781]'}`}
        >
          {starred && !msg.deleted && <Star size={11} className="fill-current" aria-label={t('Starred')} />}
          {msg.edited_at && !msg.deleted && <span>{msg.edited_by_admin ? t('Edited by admin') : t('Edited')}</span>}
          {timeShort(msg.created_at)}
          {mine && !msg.deleted && <Ticks state={tickState(msg, conv)} onDark={onPicture} />}
        </span>

        {msg.local === 'failed' && (
          <button type="button" onClick={() => onMenu(msg)} className={`block text-left text-[12px] text-red-600 pt-1 pb-4 ${visual ? 'px-1.5' : ''}`}>
            {msg.error ? t('Not sent: {why}', { why: t(msg.error) }) : t('Not sent')}. {t('Tap for options.')}
          </button>
        )}

        {grouped.size > 0 && (
          <button
            type="button"
            onClick={() => onMenu(msg)}
            aria-label={t('Reactions')}
            className={`absolute -bottom-4 ${mine ? 'right-2' : 'left-2'} flex items-center gap-0.5 rounded-full bg-white border border-[#e9edef] px-1.5 h-6 text-[13px] shadow-sm`}
          >
            {[...grouped.keys()].slice(0, 3).map((e) => <span key={e}>{e}</span>)}
            {msg.reactions.length > 1 && <span className="text-[11px] text-[#667781] pl-0.5">{msg.reactions.length}</span>}
          </button>
        )}
      </div>
    </div>
  )
})

/** The line a finished call leaves in the chat: "Voice call 2:05", "Missed voice call". */
function CallLine({ call, mine }: { call: CallMeta | undefined; mine: boolean }) {
  const w = callWords(call, mine)
  return (
    <span data-testid="call-line" data-outcome={call?.outcome ?? ''} className="flex items-center gap-2.5 pr-10 py-0.5 min-w-[170px]">
      <span className={`h-9 w-9 shrink-0 rounded-full flex items-center justify-center ${w.missed ? 'bg-red-100 text-red-600' : 'bg-black/5 text-[#54656f]'}`}>
        {w.missed ? <PhoneMissed size={18} /> : <Phone size={18} />}
      </span>
      <span className="min-w-0">
        <span className={`block text-[14.2px] leading-[19px] ${w.missed ? 'text-red-600' : 'text-[#111b21]'}`}>{w.title}</span>
        {w.detail && <span className="block text-[12.5px] leading-4 text-[#667781]">{w.detail}</span>}
      </span>
    </span>
  )
}
