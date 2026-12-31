import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { useLocation, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { ArrowLeft, ChevronDown, Clock, MoreVertical, Phone, Pin, Sparkles, Upload } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { conversationTitle, dayKey, dayLabel, firstName, lastSeenText, personName, previewText } from '../lib/format'
import { AI_WAIT_MS, isAiChat, useAi } from '../lib/ai'
import { startCall, useCall } from '../lib/call'
import { useGroupMembers, useNow } from '../lib/hooks'
import { refusal } from '../lib/media'
import { useScheduled } from '../lib/schedule'
import { EMPTY_LIST } from '../lib/messages'
import { closeConversation, loadOlder, maybeMarkRead, openConversation, sendFiles, setChatPrefs, useChat } from '../lib/store'
import { joinTyping } from '../lib/typing'
import type { Message } from '../types'
import { AckDialog } from './AckDialog'
import { ConversationAvatar, IconButton, Spinner } from './bits'
import { Composer } from './Composer'
import { ForwardDialog } from './ForwardDialog'
import { MediaViewer, type ViewerItem } from './MediaViewer'
import { MessageBubble } from './MessageBubble'
import { MessageMenu } from './MessageMenu'
import { PollCreate } from './PollCreate'
import { ScheduledList } from './ScheduleDialog'
import { SendFiles } from './SendFiles'
import { TaskDialog } from './TaskDialog'
import { onViewportChange } from '../lib/viewport'
import { t } from '../i18n'

// Date labels and the "N unread messages" line are rows of their own. Tried and measured
// (e2e "long chat" test): drawing them inside the message row instead makes the first
// row change height by a lot when older messages load, and the view then jumps ~100 px.
// With separate rows, and the top date label held back until its day is fully loaded
// (see below), the view moves 0 px when older messages load.
type Row =
  | { type: 'day'; key: string; label: string }
  | { type: 'unread'; key: string; count: number }
  | { type: 'msg'; key: string; msg: Message; showName: boolean; tail: boolean }

/** Virtuoso needs a large starting index so older messages can be added above without the view jumping. */
const BASE_INDEX = 1_000_000
const FAR_FUTURE = '2099-12-31T00:00:00Z'
const MAX_FILES_AT_ONCE = 30

// The strip above the first message. It keeps one height whether or not it is loading,
// and it is one fixed component, so the list never has to re-measure it mid-scroll.
function ListHeader({ context }: { context?: { loadingOlder: boolean } }) {
  return <div className="h-10 flex items-center justify-center">{context?.loadingOlder && <Spinner />}</div>
}
function ListFooter() {
  return <div className="h-2" />
}
const LIST_PARTS = { Header: ListHeader, Footer: ListFooter }

export function ConversationView({ id, onBack, onInfo }: {
  id: string
  onBack: () => void
  onInfo: () => void
}) {
  const conv = useChat((s) => s.convs[id])
  const list = useChat((s) => s.lists[id]) ?? EMPTY_LIST
  const ai = useAi()
  const aiChat = isAiChat(conv)
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const boot = useChat((s) => s.boot)
  const callsOn = useCall((s) => s.enabled)
  const members = useGroupMembers(id, conv?.type === 'group' && conv.origin !== 'bot')
  const starred = useChat((s) => s.starred)
  const scheduled = useScheduled(id)

  const [error, setError] = useState<string | null>(null)
  const [menuMsg, setMenuMsg] = useState<Message | null>(null)
  const [replyTo, setReplyTo] = useState<Message | null>(null)
  const [editing, setEditing] = useState<Message | null>(null)
  const [atBottom, setAtBottom] = useState(true)
  const [newBelow, setNewBelow] = useState(0)
  const [flash, setFlash] = useState<string | null>(null)
  const [typingBy, setTypingBy] = useState<Record<string, number>>({})
  // dialogs opened from a message's menu, and from the attach menu
  const [forwardMsg, setForwardMsg] = useState<Message | null>(null)
  const [taskMsg, setTaskMsg] = useState<Message | null>(null)
  const [ackId, setAckId] = useState<string | null>(null)
  const [pollOpen, setPollOpen] = useState(false)
  const [scheduledOpen, setScheduledOpen] = useState(false)

  const virtuoso = useRef<VirtuosoHandle>(null)
  const forceBottom = useRef(false)
  const typing = useRef<ReturnType<typeof joinTyping> | null>(null)

  const now = useNow()

  // This screen is created fresh for each chat (keyed by id in ChatPage), so state starts clean.
  useEffect(() => {
    openConversation(id).catch((e: Error) => setError(e.message))
    return () => closeConversation(id)
  }, [id])

  // What was unread at the moment the chat was opened, for the "N unread messages" line.
  const [opened, setOpened] = useState<{ readSeq: number; unread: number } | null>(null)
  if (!opened && conv) setOpened({ readSeq: conv.last_read_seq, unread: conv.unread })

  // "typing…" channel, only while this chat is open and I am in it.
  const isMember = !!conv?.is_member
  useEffect(() => {
    if (!isMember || !me) return
    const tp = joinTyping(id, me, (by) => setTypingBy((cur) => ({ ...cur, [by]: Date.now() + 5000 })))
    typing.current = tp
    const sweep = setInterval(() => {
      setTypingBy((cur) => {
        const now = Date.now()
        const next = Object.fromEntries(Object.entries(cur).filter(([, until]) => until > now))
        return Object.keys(next).length === Object.keys(cur).length ? cur : next
      })
    }, 1500)
    return () => {
      clearInterval(sweep)
      tp.leave()
      typing.current = null
    }
  }, [id, me, isMember])

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    const isGroup = conv?.type === 'group'
    let prev: Message | null = null
    let prevDay = ''
    let unreadPlaced = false
    for (const m of list.items) {
      const day = dayKey(m.created_at)
      const newDay = day !== prevDay
      // The date label above the oldest loaded message waits until we know that message really
      // is the first of its day (nothing older left to load). Otherwise the label would sit still
      // while older messages of the same day are slipped in under it, which the list cannot
      // follow: it only understands "rows added on top". This way every load is exactly that.
      if (newDay && (out.length > 0 || !list.hasOlder)) out.push({ type: 'day', key: 'day-' + day, label: dayLabel(m.created_at) })
      if (!unreadPlaced && opened && opened.unread > 0 && m.seq != null && m.seq > opened.readSeq && m.sender_id !== me && m.kind !== 'system') {
        out.push({ type: 'unread', key: 'unread', count: opened.unread })
        unreadPlaced = true
        prev = null
      }
      const tail = newDay || !prev || prev.kind === 'system' || prev.sender_id !== m.sender_id || prev.bot !== m.bot
      out.push({ type: 'msg', key: m.id, msg: m, tail, showName: !!isGroup && tail })
      prev = m
      prevDay = day
    }
    return out
  }, [list.items, list.hasOlder, conv?.type, me, opened])

  // Keep the view still when older messages are added above: find how far the
  // first message we were showing has moved down, and shift the index base by that.
  const [anchor, setAnchor] = useState<{ key: string; index: number; first: number } | null>(null)
  const firstMsgIndex = rows.findIndex((r) => r.type === 'msg')
  let firstItemIndex = BASE_INDEX
  if (firstMsgIndex >= 0) {
    const key = rows[firstMsgIndex].key
    if (!anchor) {
      setAnchor({ key, index: firstMsgIndex, first: BASE_INDEX })
    } else {
      const at = rows.findIndex((r) => r.key === anchor.key)
      const moved = at >= 0 ? at - anchor.index : 0
      firstItemIndex = anchor.first - Math.max(moved, 0)
      if (anchor.key !== key || anchor.index !== firstMsgIndex || anchor.first !== firstItemIndex) {
        setAnchor({ key, index: firstMsgIndex, first: firstItemIndex })
      }
    }
  }

  // When a new message lands at the bottom: count it if the person is reading further up,
  // and end the "typing…" line for whoever sent it.
  const lastKey = rows.length ? rows[rows.length - 1].key : ''
  const [seenLastKey, setSeenLastKey] = useState(lastKey)
  if (lastKey !== seenLastKey) {
    setSeenLastKey(lastKey)
    const last = rows[rows.length - 1]
    if (last?.type === 'msg') {
      const by = last.msg.sender_id
      if (!atBottom && by !== me && seenLastKey !== '') setNewBelow((n) => n + 1)
      if (by && by in typingBy) setTypingBy(Object.fromEntries(Object.entries(typingBy).filter(([k]) => k !== by)))
    }
  }

  // Holding the view still when older messages arrive. The list does this itself, except
  // when the very first row of the chat is on screen (it then skips its correction), which
  // is what happens on the last, short page at the start of a chat. So: note where the first
  // visible message is just before the older ones are shown, wait until the list has
  // finished moving things, and nudge the scroll by whatever difference is left.
  // On a normal page that difference is zero and nothing happens.
  const scrollerEl = useRef<HTMLElement | null>(null)
  const holdStill = useCallback(() => {
    const sc = scrollerEl.current
    if (!sc) return
    const top = sc.getBoundingClientRect().top
    const anchorEl = [...sc.querySelectorAll<HTMLElement>('[data-msg-row]')].find((el) => el.getBoundingClientRect().bottom > top)
    const key = anchorEl?.dataset.msgRow
    if (!anchorEl || !key) return
    const was = anchorEl.getBoundingClientRect().bottom
    let last = NaN
    let same = 0
    let frames = 0
    const step = () => {
      frames++
      const el = sc.querySelector<HTMLElement>(`[data-msg-row="${key}"]`)
      if (!el) return
      const diff = el.getBoundingClientRect().bottom - was
      same = Math.abs(diff - last) < 0.5 ? same + 1 : 0
      last = diff
      if (same >= 2 && frames >= 4) {
        // settled (and the person is not scrolling, or it would still be changing)
        if (Math.abs(diff) > 1 && Math.abs(diff) < 400) sc.scrollBy(0, diff)
        return
      }
      if (frames < 15) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }, [])

  const scrollToBottom = useCallback(() => {
    virtuoso.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' })
    setNewBelow(0)
  }, [])

  // The keyboard opening makes the list shorter. If the person was on the newest message, stay there.
  const atBottomNow = useRef(true)
  useEffect(() => {
    atBottomNow.current = atBottom
  }, [atBottom])
  useEffect(() => onViewportChange(() => {
    if (!atBottomNow.current) return
    requestAnimationFrame(() => virtuoso.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'auto' }))
  }), [])

  const jumpTo = useCallback((messageId: string) => {
    const index = rows.findIndex((r) => r.key === messageId)
    if (index < 0) {
      toast.message(t('That message is further up. Scroll up to load older messages.'))
      return
    }
    virtuoso.current?.scrollToIndex({ index, align: 'center', behavior: 'smooth' })
    setFlash(messageId)
    setTimeout(() => setFlash((f) => (f === messageId ? null : f)), 1600)
  }, [rows])

  const openMenu = useCallback((m: Message) => setMenuMsg(m), [])
  const openAcks = useCallback((m: Message) => setAckId(m.id), [])
  const closeAcks = useCallback(() => setAckId(null), [])

  // Files chosen, pasted or dropped, waiting on the preview screen. `n` gives each pick a fresh screen.
  const [outgoing, setOutgoing] = useState<{ n: number; files: File[]; asDocument: boolean } | null>(null)
  const [dragging, setDragging] = useState(false)
  const maxFileMb = boot?.max_file_mb ?? 50
  const blockedTypes = boot?.blocked_file_types
  const pickFiles = useCallback((files: File[], asDocument: boolean) => {
    if (aiChat) {
      toast.message(t('Hagerstone AI reads typed questions and voice notes only.'))
      return
    }
    // Say no here, before the preview opens: too big, empty, or a program file.
    const ok: File[] = []
    for (const f of files) {
      const why = refusal(f, maxFileMb, blockedTypes ?? [])
      if (why) toast.error(why)
      else ok.push(f)
    }
    if (ok.length > MAX_FILES_AT_ONCE) toast.message(t('Only the first {n} files were taken. Send the rest after these.', { n: MAX_FILES_AT_ONCE }))
    if (ok.length) setOutgoing((cur) => ({ n: (cur?.n ?? 0) + 1, files: ok.slice(0, MAX_FILES_AT_ONCE), asDocument }))
  }, [maxFileMb, blockedTypes, aiChat])

  // The photo or video open on the whole screen. It is kept in the browser's history,
  // so the phone's back button closes the picture and not the chat.
  const navigate = useNavigate()
  const location = useLocation()
  const viewing = (location.state as { viewer?: string } | null)?.viewer ?? null
  const showMedia = useCallback((path: string) => {
    const st = (window.history.state?.usr ?? {}) as Record<string, unknown>
    navigate(window.location.pathname, { state: { ...st, viewer: path }, replace: 'viewer' in st })
  }, [navigate])
  const closeMedia = useCallback(() => navigate(-1), [navigate])

  // Opened from the starred list or a notification with a message to show: go to it once it is loaded.
  const wanted = (location.state as { jump?: string } | null)?.jump ?? null
  const [jumped, setJumped] = useState<string | null>(null)
  useEffect(() => {
    if (!wanted || wanted === jumped || !list.loaded) return
    const timer = setTimeout(() => {
      setJumped(wanted)
      jumpTo(wanted)
    }, 250)
    return () => clearTimeout(timer)
  }, [wanted, jumped, list.loaded, jumpTo])
  const visuals = useMemo<ViewerItem[]>(() => {
    const out: ViewerItem[] = []
    for (const m of list.items) {
      if (!m.deleted && (m.kind === 'image' || m.kind === 'video') && m.attachments[0]) out.push({ msg: m, att: m.attachments[0] })
    }
    return out
  }, [list.items])

  if (error && !conv) {
    return (
      <div className="h-full flex flex-col items-center justify-center gap-3 bg-[#efeae2] text-sm text-[#54656f] p-6 text-center">
        <p>{error}</p>
        <button type="button" onClick={onBack} className="text-[#008069] font-medium">{t('Back to chats')}</button>
      </div>
    )
  }
  if (!conv || !boot) {
    return <div className="h-full flex items-center justify-center bg-[#efeae2]"><Spinner /></div>
  }

  const title = conversationTitle(conv, people, me)
  const typers = Object.keys(typingBy)
  const muted = !!conv.muted_until && new Date(conv.muted_until).getTime() > now
  let subtitle: string
  if (typers.length > 0) {
    subtitle = conv.type === 'dm' ? t('typing…')
      : typers.length === 1 ? t('{name} is typing…', { name: firstName(personName(people, typers[0])) }) : t('{n} people are typing…', { n: typers.length })
  } else if (conv.type === 'dm') {
    subtitle = conv.other_id === me ? t('Message yourself') : lastSeenText(people[conv.other_id ?? '']?.last_seen_at ?? null)
  } else if (aiChat) {
    subtitle = t('Answers from a live check of the company data')
  } else if (conv.origin === 'bot') {
    subtitle = t('Alerts from the Hub')
  } else if (members) {
    const names = members.map((m) => (m.employee_id === me ? t('You') : firstName(personName(people, m.employee_id))))
    subtitle = names.length <= 6 ? names.join(', ') : `${names.slice(0, 5).join(', ')} +${names.length - 5}`
  } else {
    subtitle = conv.member_count === 1 ? t('1 member') : t('{n} members', { n: conv.member_count })
  }

  let blocked: string | null = null
  if (boot.mode !== 'on') blocked = t('Chat is read-only right now.')
  else if (conv.has_left) blocked = t('You can no longer send messages here because you are not a member of this group.')
  else if (!conv.is_member) blocked = t('You are viewing this chat as superadmin. You are not a member.')
  else if (aiChat && !ai.allowed) blocked = t('Hagerstone AI is switched off right now.')
  else if (conv.origin === 'bot' && !aiChat) blocked = t('Alerts from the Hub arrive here. You cannot reply in this chat.')
  else if (conv.only_admins_post && !conv.can_manage) blocked = t('Only admins can send messages in this group.')
  const pinned = conv.pinned_message ?? null
  // My question is the newest message: the AI is still working on it.
  const lastMsg = list.items[list.items.length - 1]
  const aiBusy = aiChat && !blocked && !!lastMsg && lastMsg.sender_id === me && lastMsg.local !== 'failed'
    && (lastMsg.kind === 'text' || lastMsg.kind === 'audio') && now - new Date(lastMsg.created_at).getTime() < AI_WAIT_MS
  const ackMsg = ackId ? list.items.find((m) => m.id === ackId) ?? null : null

  return (
    <div
      className="relative h-full flex flex-col bg-[#efeae2]"
      onDragOver={(e) => {
        if (blocked || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        if (!dragging) setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(e) => {
        if (blocked || !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        setDragging(false)
        const files = [...e.dataTransfer.files]
        if (files.length) pickFiles(files, false)
      }}
    >
      <header className="flex items-center gap-1 bg-[#f0f2f5] h-[60px] shrink-0 pl-1 pr-2 border-b border-[#e9edef]">
        <IconButton label={t('Back to chats')} onClick={onBack} className="md:hidden"><ArrowLeft size={22} /></IconButton>
        <button type="button" onClick={onInfo} className="flex items-center gap-3 flex-1 min-w-0 text-left md:pl-3 py-1.5" aria-label={t('Chat details')}>
          <ConversationAvatar conv={conv} title={title} size={40} />
          <div className="min-w-0">
            <div className="text-[16px] text-[#111b21] truncate leading-5">{title}</div>
            <div className={`text-[13px] truncate leading-4 ${typers.length ? 'text-[#008069]' : 'text-[#667781]'}`}>{subtitle}</div>
          </div>
        </button>
        {callsOn && conv.type === 'dm' && conv.origin !== 'bot' && conv.is_member && !!conv.other_id && conv.other_id !== me
          && people[conv.other_id]?.active !== false && (
          <button
            type="button"
            data-testid="call-button"
            aria-label={t('Voice call')}
            title={t('Voice call')}
            onClick={() => void startCall(id, conv.other_id!)}
            className="h-10 w-10 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5"
          >
            <Phone size={20} />
          </button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={t('Chat menu')} className="h-10 w-10 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5">
              <MoreVertical size={20} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onSelect={onInfo}>{conv.type === 'group' ? t('Group info') : t('Contact info')}</DropdownMenuItem>
            {conv.is_member && (
              <>
                <DropdownMenuItem onSelect={() => void setChatPrefs(id, muted ? { unmute: true } : { mutedUntil: FAR_FUTURE }).catch((e: Error) => toast.error(t(e.message)))}>
                  {muted ? t('Unmute notifications') : t('Mute notifications')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void setChatPrefs(id, { pinned: !conv.pinned_at }).catch((e: Error) => toast.error(t(e.message)))}>
                  {conv.pinned_at ? t('Unpin chat') : t('Pin chat')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void setChatPrefs(id, { archived: !conv.archived }).catch((e: Error) => toast.error(t(e.message)))}>
                  {conv.archived ? t('Unarchive chat') : t('Archive chat')}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => {
                    if (window.confirm(t('Clear all messages in this chat for you? Other people keep their copy.'))) {
                      void setChatPrefs(id, { clear: true }).catch((e: Error) => toast.error(t(e.message)))
                    }
                  }}
                >
                  {t('Clear chat')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {pinned && (
        <button
          type="button"
          onClick={() => jumpTo(pinned.id)}
          aria-label={t('Pinned message')}
          className="flex items-center gap-2 bg-white/95 border-b border-[#e9edef] px-4 h-11 shrink-0 text-left"
        >
          <Pin size={15} className="shrink-0 text-[#008069]" />
          <span className="flex-1 min-w-0 truncate text-[13.5px] text-[#111b21]">
            <span className="text-[#008069] font-medium">{pinned.bot ?? firstName(personName(people, pinned.sender_id, me))}: </span>
            {previewText(pinned)}
          </span>
        </button>
      )}

      <div className="relative flex-1 min-h-0">
        {!list.loaded ? (
          <div className="h-full flex items-center justify-center">
            {error ? <p className="text-sm text-[#54656f] px-6 text-center">{error}</p> : <Spinner />}
          </div>
        ) : rows.length === 0 ? (
          <div className="h-full flex items-center justify-center px-8">
            <span className="bg-[#ffeecd] text-[#54656f] text-[13px] rounded-lg px-3 py-2 text-center shadow-sm">
              {t('No messages yet. Say hello.')}
            </span>
          </div>
        ) : (
          <Virtuoso
            ref={virtuoso}
            className="h-full"
            data={rows}
            firstItemIndex={firstItemIndex}
            initialTopMostItemIndex={(() => {
              const u = rows.findIndex((r) => r.type === 'unread')
              return u >= 0 ? { index: u, align: 'start' as const } : rows.length - 1
            })()}
            computeItemKey={(_, row) => row.key}
            scrollerRef={(el) => { scrollerEl.current = el instanceof HTMLElement ? el : null }}
            startReached={() => void loadOlder(id, holdStill)}
            atBottomThreshold={80}
            atBottomStateChange={(bottom) => {
              setAtBottom(bottom)
              if (bottom) {
                setNewBelow(0)
                maybeMarkRead(id)
              }
            }}
            followOutput={(isAtBottom) => {
              if (forceBottom.current) {
                forceBottom.current = false
                return 'auto'
              }
              return isAtBottom ? 'smooth' : false
            }}
            increaseViewportBy={{ top: 600, bottom: 300 }}
            context={{ loadingOlder: !!list.loadingOlder }}
            components={LIST_PARTS}
            itemContent={(_, row) => {
              if (row.type === 'day') {
                return (
                  <div className="flex justify-center py-2">
                    <span className="bg-white/95 text-[#54656f] text-[12.5px] rounded-lg px-3 py-1 shadow-sm">{row.label}</span>
                  </div>
                )
              }
              if (row.type === 'unread') {
                return (
                  // padding, not margin: a margin would not be counted in the row's measured height
                  <div className="py-1">
                    <div className="flex justify-center py-2 bg-white/40">
                      <span className="bg-white text-[#54656f] text-[12.5px] rounded-full px-4 py-1 shadow-sm">
                        {row.count === 1 ? t('1 unread message') : t('{n} unread messages', { n: row.count })}
                      </span>
                    </div>
                  </div>
                )
              }
              return (
                <div data-msg-row={row.key} className={`transition-colors duration-700 ${flash === row.key ? 'bg-[#00a884]/20' : ''}`}>
                  <MessageBubble
                    msg={row.msg}
                    conv={conv}
                    people={people}
                    me={me}
                    showName={row.showName}
                    tail={row.tail}
                    starred={!!starred[row.key]}
                    onAcks={openAcks}
                    onMenu={openMenu}
                    onJump={jumpTo}
                    onOpenMedia={showMedia}
                  />
                </div>
              )
            }}
          />
        )}

        {!atBottom && list.loaded && rows.length > 0 && (
          <button
            type="button"
            aria-label={t('Go to latest message')}
            onClick={scrollToBottom}
            className="absolute right-4 bottom-4 h-10 w-10 rounded-full bg-white shadow-md flex items-center justify-center text-[#54656f]"
          >
            <ChevronDown size={22} />
            {newBelow > 0 && (
              <span className="absolute -top-2 -left-1 min-w-5 h-5 px-1 rounded-full bg-[#00a884] text-white text-xs flex items-center justify-center">
                {newBelow}
              </span>
            )}
          </button>
        )}
      </div>

      {scheduled.length > 0 && !blocked && (
        <button
          type="button"
          onClick={() => setScheduledOpen(true)}
          className="flex items-center gap-2 bg-[#f0f2f5] border-t border-[#e9edef] px-4 h-9 shrink-0 text-[13px] text-[#54656f] text-left"
        >
          <Clock size={14} className="text-[#008069]" />
          <span className="flex-1">{scheduled.length === 1 ? t('1 scheduled message') : t('{n} scheduled messages', { n: scheduled.length })}</span>
          <span className="text-[#008069] font-medium">{t('View')}</span>
        </button>
      )}

      {aiBusy && (
        <div data-testid="ai-busy" role="status" className="flex items-center gap-2 bg-[#f0f2f5] px-4 pt-2 text-[13px] text-[#54656f]">
          <Sparkles size={15} className="shrink-0 text-[#5b4bd6] animate-pulse" />
          {t('Hagerstone AI is checking the data…')}
        </div>
      )}
      {blocked ? (
        <div className="bg-[#f0f2f5] text-center text-[13px] text-[#54656f] px-6 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))]">{blocked}</div>
      ) : (
        <Composer
          conv={conv}
          plain={aiChat}
          memberIds={members?.map((m) => m.employee_id) ?? []}
          replyTo={replyTo}
          editing={editing}
          onCancelReply={() => setReplyTo(null)}
          onCancelEdit={() => setEditing(null)}
          onTyping={() => typing.current?.typing()}
          onSent={() => {
            typing.current?.sent()
            forceBottom.current = true
            requestAnimationFrame(scrollToBottom)
          }}
          onFiles={pickFiles}
          onPoll={() => setPollOpen(true)}
          onVoice={(voice) => {
            sendFiles(id, [voice], '', { replyTo })
            setReplyTo(null)
            forceBottom.current = true
            requestAnimationFrame(scrollToBottom)
          }}
        />
      )}

      {dragging && !outgoing && (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-[#e9edef]/90 border-2 border-dashed border-[#00a884] text-[#008069]">
          <Upload size={40} />
          <span className="text-[15px] font-medium">{t('Drop files here to send them')}</span>
        </div>
      )}

      {outgoing && !blocked && (
        <SendFiles
          key={outgoing.n}
          conversationId={id}
          title={title}
          files={outgoing.files}
          asDocument={outgoing.asDocument}
          onClose={() => setOutgoing(null)}
          onSend={(ready, caption) => {
            sendFiles(id, ready, caption, { replyTo })
            setOutgoing(null)
            setReplyTo(null)
            forceBottom.current = true
            requestAnimationFrame(scrollToBottom)
          }}
        />
      )}

      {viewing && <MediaViewer items={visuals} path={viewing} people={people} me={me} onClose={closeMedia} onShow={showMedia} />}

      <MessageMenu
        key={menuMsg?.id ?? 'closed'}
        msg={menuMsg ? (list.items.find((m) => m.id === menuMsg.id) ?? menuMsg) : null}
        conv={conv}
        onClose={() => setMenuMsg(null)}
        onReply={(m) => { setEditing(null); setReplyTo(m) }}
        onEdit={(m) => { setReplyTo(null); setEditing(m) }}
        onForward={setForwardMsg}
        onTask={setTaskMsg}
        onAcks={openAcks}
      />

      {forwardMsg && <ForwardDialog msg={forwardMsg} onClose={() => setForwardMsg(null)} />}
      {taskMsg && <TaskDialog msg={taskMsg} conv={conv} onClose={() => setTaskMsg(null)} />}
      {ackMsg && <AckDialog msg={ackMsg} onClose={closeAcks} />}
      {pollOpen && (
        <PollCreate
          conversationId={id}
          onClose={() => setPollOpen(false)}
          onCreated={() => {
            forceBottom.current = true
            requestAnimationFrame(scrollToBottom)
          }}
        />
      )}
      {scheduledOpen && <ScheduledList rows={scheduled} onClose={() => setScheduledOpen(false)} />}
    </div>
  )
}
