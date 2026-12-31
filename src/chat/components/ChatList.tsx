import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeft, AtSign, BellOff, BellRing, ClipboardList, Languages, MessageSquarePlus, MoreVertical, Pin, Search, ShieldCheck, Smartphone, Sparkles, Star, UserRound, WifiOff, X } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { setLang, useLang } from '../i18n'
import { openAi, useAi } from '../lib/ai'
import { api } from '../lib/api'
import { conversationTitle, firstName, listTime, personName, previewText, systemText, tickState } from '../lib/format'
import { dismissSetup, needsSetup, setupDismissed, useDevice } from '../lib/push'
import { useChat } from '../lib/store'
import { tasksWaitingForMe, useTasks } from '../lib/tasks'
import type { Conversation, Message } from '../types'
import { ConversationAvatar, IconButton, Spinner, Ticks } from './bits'
import { t } from '../i18n'

type Filter = 'all' | 'unread' | 'groups' | 'archived'

function isMuted(c: Conversation): boolean {
  return !!c.muted_until && new Date(c.muted_until).getTime() > Date.now()
}

export function ChatList({ activeId, onOpen, onNewChat, onAdmin, onHome, onSetup, onStarred, onProfile, onTasks }: {
  activeId: string | null
  onOpen: (id: string) => void
  onNewChat: () => void
  onAdmin: () => void
  onHome: () => void
  onSetup: () => void
  onStarred: () => void
  onProfile: () => void
  onTasks: () => void
}) {
  const lang = useLang()
  const convs = useChat((s) => s.convs)
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const role = useChat((s) => s.boot?.role)
  const connection = useChat((s) => s.connection)
  const myTasks = useTasks((s) => s.mine)
  const tasksWaiting = tasksWaitingForMe(myTasks, me)
  // The tasks button is there for anyone who has a task, can give one, or once follow-ups are on.
  const hasTasks = !!myTasks && (myTasks.enabled || myTasks.can_give || myTasks.tasks.length > 0)
  // "Hagerstone AI": only for the people the server says have it
  const ai = useAi()
  const askAi = () => void openAi().then(onOpen, (e: Error) => toast.error(t(e.message)))
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const device = useDevice()
  const hasPushKey = useChat((s) => !!s.boot?.vapid_public_key)
  const [later, setLater] = useState(setupDismissed)
  const remind = !later && needsSetup(device, hasPushKey)
  const [result, setResult] = useState<{ q: string; rows: Message[] } | null>(null)

  const q = query.trim().toLowerCase()
  // Results only count while they belong to what is typed right now.
  const wantSearch = q.length >= 2
  const found = wantSearch && result?.q === q ? result.rows : null
  const searching = wantSearch && result?.q !== q

  const rows = useMemo(() => {
    let list = Object.values(convs)
    list = list.filter((c) => (filter === 'archived' ? c.archived : !c.archived))
    if (filter === 'unread') list = list.filter((c) => c.unread > 0)
    if (filter === 'groups') list = list.filter((c) => c.type === 'group')
    if (q) list = list.filter((c) => conversationTitle(c, people, me).toLowerCase().includes(q))
    return list.sort((a, b) => {
      if (!!a.pinned_at !== !!b.pinned_at) return a.pinned_at ? -1 : 1
      return b.last_message_at.localeCompare(a.last_message_at)
    })
  }, [convs, people, me, filter, q])

  const archivedCount = useMemo(() => Object.values(convs).filter((c) => c.archived).length, [convs])

  // Search inside messages too, a moment after the person stops typing.
  useEffect(() => {
    if (q.length < 2) return
    let cancelled = false
    const timer = setTimeout(() => {
      api.search(q)
        .then((rows) => { if (!cancelled) setResult({ q, rows }) })
        .catch(() => { if (!cancelled) setResult({ q, rows: [] }) })
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [q])

  const chips: { key: Filter; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'unread', label: 'Unread' },
    { key: 'groups', label: 'Groups' },
    ...(archivedCount > 0 ? [{ key: 'archived' as Filter, label: `${t('Archived')} (${archivedCount})` }] : []),
  ]

  return (
    <div className="flex flex-col h-full bg-white">
      <header className="flex items-center gap-1 pl-2 pr-2 h-[60px] shrink-0">
        <IconButton label={t('Back to Hub')} onClick={onHome}><ArrowLeft size={20} /></IconButton>
        <h1 className="text-[22px] font-bold text-[#111b21] flex-1">{t('Chats')}</h1>
        {role === 'superadmin' && (
          <IconButton label={t('Chat admin')} onClick={onAdmin}><ShieldCheck size={20} /></IconButton>
        )}
        {ai.allowed && (
          <IconButton label={t('Hagerstone AI')} onClick={askAi}><Sparkles size={20} className="text-[#5b4bd6]" /></IconButton>
        )}
        {hasTasks && (
          <span className="relative">
            <IconButton label={t('My tasks')} onClick={onTasks}><ClipboardList size={20} /></IconButton>
            {tasksWaiting > 0 && (
              <span data-testid="tasks-badge" className="pointer-events-none absolute top-0.5 right-0.5 min-w-[17px] h-[17px] px-1 rounded-full bg-[#d92d20] text-white text-[10.5px] font-medium flex items-center justify-center">
                {tasksWaiting > 99 ? '99+' : tasksWaiting}
              </span>
            )}
          </span>
        )}
        <IconButton label={t('Set up this device')} onClick={onSetup}><Smartphone size={20} /></IconButton>
        <IconButton label={t('New chat')} onClick={onNewChat}><MessageSquarePlus size={20} /></IconButton>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={t('More')} className="h-10 w-10 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5">
              <MoreVertical size={20} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem onSelect={onProfile}>
              <UserRound size={16} className="mr-2" /> {t('My profile')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onStarred}>
              <Star size={16} className="mr-2" /> {t('Starred messages')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {/* each language is named in its own script, so it can be found from either side */}
            <DropdownMenuItem onSelect={() => setLang(lang === 'hi' ? 'en' : 'hi')}>
              <Languages size={16} className="mr-2" /> {lang === 'hi' ? t('English') : t('हिंदी (Hindi)')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {remind && (
        <div className="flex items-center gap-3 bg-[#d9fdd3] px-3 py-2.5" role="region" aria-label={t('Notifications are off')}>
          <span className="h-10 w-10 shrink-0 rounded-full bg-white text-[#008069] flex items-center justify-center"><BellRing size={20} /></span>
          <button type="button" onClick={onSetup} className="flex-1 min-w-0 text-left">
            <span className="block text-[15px] font-medium text-[#111b21]">{t('Turn on notifications')}</span>
            <span className="block text-[13px] text-[#54656f] truncate">{t('Get new messages on this device')}</span>
          </button>
          <button type="button" aria-label={t('Not now')} onClick={() => { dismissSetup(); setLater(true) }} className="h-8 w-8 shrink-0 flex items-center justify-center rounded-full hover:bg-black/5">
            <X size={16} className="text-[#54656f]" />
          </button>
        </div>
      )}

      {connection !== 'online' && (
        <div className="flex items-center gap-2 bg-[#fff3c4] text-[#54400a] text-xs px-4 py-1.5" role="status">
          {connection === 'offline' ? <WifiOff size={14} /> : <Spinner className="!h-3.5 !w-3.5 !border-[#54400a] !border-t-transparent" />}
          {connection === 'offline' ? t('No internet. Messages will send when you are back online.') : t('Connecting…')}
        </div>
      )}

      <div className="px-3 pb-2">
        <div className="flex items-center gap-2 rounded-full bg-[#f0f2f5] px-4 h-10">
          <Search size={16} className="text-[#54656f]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('Search')}
            aria-label={t('Search chats and messages')}
            className="flex-1 bg-transparent outline-none text-[15px] placeholder:text-[#667781]"
          />
          {query && (
            <button type="button" aria-label={t('Clear search')} onClick={() => setQuery('')}>
              <X size={16} className="text-[#54656f]" />
            </button>
          )}
        </div>
      </div>

      {!q && (
        <div className="flex gap-2 px-3 pb-2 overflow-x-auto shrink-0">
          {chips.map((c) => (
            <button
              key={c.key}
              type="button"
              onClick={() => setFilter(c.key)}
              className={`shrink-0 rounded-full px-3 py-1 text-sm ${filter === c.key ? 'bg-[#d9fdd3] text-[#008069]' : 'bg-[#f0f2f5] text-[#54656f]'}`}
            >
              {t(c.label)}
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        {rows.length === 0 && !q && (
          <div className="text-center text-sm text-[#667781] px-8 py-12">
            {filter === 'all' ? (
              <>
                <p className="mb-3">{t('No chats yet.')}</p>
                <button type="button" onClick={onNewChat} className="text-[#008069] font-medium">{t('Start a chat')}</button>
              </>
            ) : t('Nothing here.')}
          </div>
        )}

        {q && rows.length > 0 && <SectionLabel>{t('Chats')}</SectionLabel>}
        {rows.map((c) => (
          <ChatRow key={c.id} conv={c} title={conversationTitle(c, people, me)} active={c.id === activeId} me={me} onOpen={onOpen} />
        ))}

        {q.length >= 2 && (
          <>
            <SectionLabel>{t('Messages')}</SectionLabel>
            {searching && <div className="flex justify-center py-4"><Spinner /></div>}
            {!searching && found?.length === 0 && <p className="text-center text-sm text-[#667781] py-4">{t('No messages found')}</p>}
            {!searching && found?.map((m) => {
              const c = convs[m.conversation_id]
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onOpen(m.conversation_id)}
                  className="w-full text-left px-4 py-2.5 hover:bg-[#f5f6f6] border-b border-[#f0f2f5]"
                >
                  <div className="flex justify-between gap-2">
                    <span className="text-[15px] text-[#111b21] truncate">{c ? conversationTitle(c, people, me) : t('Chat')}</span>
                    <span className="text-xs text-[#667781] shrink-0">{listTime(m.created_at)}</span>
                  </div>
                  <div className="text-sm text-[#667781] line-clamp-2">
                    {personName(people, m.sender_id, me)}: {m.body}
                  </div>
                </button>
              )
            })}
          </>
        )}
      </div>
    </div>
  )
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div className="px-4 pt-3 pb-1 text-xs font-medium uppercase tracking-wide text-[#008069]">{children}</div>
}

function ChatRow({ conv, title, active, me, onOpen }: {
  conv: Conversation
  title: string
  active: boolean
  me: string
  onOpen: (id: string) => void
}) {
  const people = useChat((s) => s.people)
  const last = conv.last_message
  const mine = !!last && last.sender_id === me && last.kind !== 'system'
  let preview = ''
  if (last) {
    if (last.kind === 'system') preview = systemText(last, people, me)
    else {
      // an alert chat has one sender (the Hub), so no name in front; elsewhere a bot message shows the bot's name
      const who = conv.type === 'group' && conv.origin !== 'bot' && !mine ? `${last.bot ?? firstName(personName(people, last.sender_id, me))}: ` : ''
      preview = who + previewText(last, me)
    }
  } else if (conv.type === 'group') {
    preview = t('{n} members', { n: conv.member_count })
  }

  return (
    <button
      type="button"
      onClick={() => onOpen(conv.id)}
      className={`w-full flex items-center gap-3 pl-3 pr-4 text-left ${active ? 'bg-[#f0f2f5]' : 'hover:bg-[#f5f6f6]'}`}
    >
      <ConversationAvatar conv={conv} title={title} size={49} />
      <div className="flex-1 min-w-0 py-3 border-b border-[#f0f2f5]">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[16px] text-[#111b21] truncate">{title}</span>
          <span className={`text-xs shrink-0 ${conv.unread > 0 ? 'text-[#00a884] font-medium' : 'text-[#667781]'}`}>
            {listTime(conv.last_message_at)}
          </span>
        </div>
        <div className="flex items-center gap-1 mt-0.5">
          {mine && last && !last.deleted && <Ticks state={tickState(last, conv)} />}
          <span className={`flex-1 truncate text-sm ${last?.deleted ? 'italic' : ''} ${conv.unread > 0 ? 'text-[#111b21]' : 'text-[#667781]'}`}>
            {preview}
          </span>
          {isMuted(conv) && <BellOff size={14} className="text-[#8696a0] shrink-0" aria-label={t('Muted')} />}
          {conv.pinned_at && <Pin size={14} className="text-[#8696a0] shrink-0" aria-label={t('Pinned')} />}
          {conv.unread_mention && (
            <span className="h-5 w-5 rounded-full bg-[#00a884] flex items-center justify-center shrink-0" aria-label={t('You were mentioned')}>
              <AtSign size={12} className="text-white" />
            </span>
          )}
          {conv.unread > 0 && (
            <span
              className={`min-w-5 h-5 px-1.5 rounded-full text-white text-xs font-medium flex items-center justify-center shrink-0 ${isMuted(conv) ? 'bg-[#8696a0]' : 'bg-[#00a884]'}`}
              aria-label={t('{n} unread', { n: conv.unread })}
            >
              {conv.unread > 99 ? '99+' : conv.unread}
            </span>
          )}
        </div>
      </div>
    </button>
  )
}
