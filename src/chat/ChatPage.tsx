import { useCallback, useEffect, useState } from 'react'
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Lock, MessageSquareText } from 'lucide-react'
import { useAccess } from './access'
import { CHAT_ENABLED } from './config'
import { AdminPanel } from './components/AdminPanel'
import { Spinner } from './components/bits'
import { ChatList } from './components/ChatList'
import { ConversationView } from './components/ConversationView'
import { DeviceSetup } from './components/DeviceSetup'
import { InfoPanel } from './components/InfoPanel'
import { NewChat } from './components/NewChat'
import { SetupPage } from './components/SetupPage'
import { ProfileDialog } from './components/ProfileDialog'
import { StarredDialog } from './components/StarredDialog'
import { TasksPanel } from './components/TasksPanel'
import { Welcome } from './components/Welcome'
import { useLang } from './i18n'
import { useIsMobile } from './lib/hooks'
import { retryStart, useChat } from './lib/store'
import { holdViewport } from './lib/viewport'
import { keepTapsWorking } from './lib/unfreeze'
import { LocationOffBar } from '../location/LocationHelp'
import { t } from './i18n'

/**
 * /chat and /chat/:id.
 * Computer: chat list on the left, the open chat on the right, details as a third column.
 * Phone: one screen at a time, and the phone's back button goes from a chat to the list.
 */
export default function ChatPage() {
  const { id } = useParams<{ id?: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const mobile = useIsMobile()
  const status = useChat((s) => s.status)
  const error = useChat((s) => s.error)
  const noticeDue = useChat((s) => !!s.boot && !s.boot.profile?.notice_accepted_at)
  const [newOpen, setNewOpen] = useState(false)
  const [adminOpen, setAdminOpen] = useState(false)
  const [setupOpen, setSetupOpen] = useState(false)
  const [starredOpen, setStarredOpen] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  // every chat screen is drawn again when the language is changed
  const lang = useLang()
  const access = useAccess()
  const [infoFor, setInfoFor] = useState<string | null>(null)
  // "My tasks" is opened by the address (?tasks=open, or ?tasks=<task id>), so a button in a
  // bot message, the card on a message and the phone's back button all work the same way.
  const [params] = useSearchParams()
  const tasksFocus = params.get('tasks')
  // keeps the chat exactly in the visible part of a phone screen, above the keyboard
  useEffect(() => holdViewport(), [])
  useEffect(() => keepTapsWorking(), [])

  const open = useCallback((conversationId: string) => {
    setInfoFor(null)
    // From the list this adds a history entry, so "back" returns to the list.
    // Switching between chats replaces it, so "back" never walks through every chat opened.
    navigate(`/chat/${conversationId}`, { replace: !!id, state: { fromList: true } })
  }, [navigate, id])

  const back = useCallback(() => {
    setInfoFor(null)
    if ((location.state as { fromList?: boolean } | null)?.fromList) navigate(-1)
    else navigate('/chat', { replace: true })
  }, [navigate, location.state])

  const showTasks = useCallback((taskId: string | null, push: boolean) => {
    const state = { ...(location.state as object | null), tasksPushed: push || !!(location.state as { tasksPushed?: boolean } | null)?.tasksPushed }
    navigate({ search: `?tasks=${taskId ?? 'open'}` }, { replace: !push, state })
  }, [navigate, location.state])

  const closeTasks = useCallback(() => {
    // opened from inside the app: going back closes it and leaves no extra step in the history
    if ((location.state as { tasksPushed?: boolean } | null)?.tasksPushed) navigate(-1)
    else navigate({ search: '' }, { replace: true, state: location.state })
  }, [navigate, location.state])

  // Chat is still locked for this person, but the phone can be made ready for it.
  if (CHAT_ENABLED && access.known && !access.chat && access.setup) return <SetupPage />
  // Not built in, or not switched on for this person: there is no chat screen.
  if (!CHAT_ENABLED || (access.known && !access.chat)) return <Navigate to="/dashboard" replace />
  if (!access.known) return <div className="h-[100dvh] bg-[#f0f2f5]" />

  if (status === 'idle' || status === 'loading') {
    return <div className="h-[100dvh] flex items-center justify-center bg-[#f0f2f5]"><Spinner /></div>
  }
  if (status === 'error') {
    return (
      <div className="h-[100dvh] flex flex-col items-center justify-center gap-3 bg-[#f0f2f5] p-6 text-center">
        <p className="text-[#111b21] font-medium">{t('Chat could not load')}</p>
        <p className="text-sm text-[#667781] max-w-xs">{error ?? t('Check your internet connection.')}</p>
        <button type="button" onClick={retryStart} className="rounded-full bg-[#00a884] text-white px-6 h-10 text-sm font-medium">{t('Try again')}</button>
        <button type="button" onClick={() => navigate('/dashboard')} className="text-sm text-[#54656f]">{t('Back to Hub')}</button>
      </div>
    )
  }

  const showInfo = !!id && infoFor === id
  const list = (
    <ChatList
      activeId={id ?? null}
      onOpen={open}
      onNewChat={() => setNewOpen(true)}
      onAdmin={() => setAdminOpen(true)}
      onHome={() => navigate('/dashboard')}
      onSetup={() => setSetupOpen(true)}
      onStarred={() => setStarredOpen(true)}
      onProfile={() => setProfileOpen(true)}
      onTasks={() => showTasks(null, true)}
    />
  )
  const info = showInfo ? <InfoPanel id={id} onClose={() => setInfoFor(null)} onOpenChat={open} /> : null
  const chat = id ? <ConversationView key={id} id={id} onBack={back} onInfo={() => setInfoFor(id)} /> : null

  return (
    <div key={lang} lang={lang} data-testid="chat-root" className="hs-chat-root flex flex-col overflow-hidden bg-[#d1d7db] text-[#111b21]">
      <LocationOffBar />
      {mobile ? (
        <div className="flex-1 min-h-0">{id ? (info ?? chat) : list}</div>
      ) : (
        <div className="flex-1 min-h-0 w-full flex mx-auto max-w-[1600px] bg-white shadow-sm">
          <div className="w-[30%] min-w-[320px] max-w-[440px] border-r border-[#e9edef]">{list}</div>
          <div className="flex-1 min-w-0">
            {chat ?? (
              <div className="h-full flex flex-col items-center justify-center gap-4 bg-[#f0f2f5] text-center px-8">
                <MessageSquareText size={72} strokeWidth={1} className="text-[#8696a0]" />
                <h2 className="text-[28px] font-light text-[#41525d]">{t('Hagerstone Chat')}</h2>
                <p className="text-sm text-[#667781] max-w-sm">{t('Send and receive messages with your colleagues. Choose a chat on the left, or start a new one.')}</p>
                <p className="flex items-center gap-1.5 text-xs text-[#8696a0] mt-6"><Lock size={12} /> {t('Messages stay on the company\'s own server.')}</p>
              </div>
            )}
          </div>
          {info && <div className="w-[30%] min-w-[320px] max-w-[420px] border-l border-[#e9edef]">{info}</div>}
        </div>
      )}

      <NewChat open={newOpen} onClose={() => setNewOpen(false)} onOpened={open} />
      <AdminPanel
        open={adminOpen}
        onClose={() => setAdminOpen(false)}
        onOpenChat={open}
        onOpenMessage={(conversationId, messageId) => {
          setAdminOpen(false)
          setInfoFor(null)
          navigate(`/chat/${conversationId}`, { replace: !!id, state: { fromList: true, jump: messageId } })
        }}
      />
      <DeviceSetup open={setupOpen} onClose={() => setSetupOpen(false)} />
      <ProfileDialog open={profileOpen} onClose={() => setProfileOpen(false)} />
      {starredOpen && (
        <StarredDialog
          onClose={() => setStarredOpen(false)}
          onOpen={(conversationId, messageId) => {
            setStarredOpen(false)
            setInfoFor(null)
            navigate(`/chat/${conversationId}`, { replace: !!id, state: { fromList: true, jump: messageId } })
          }}
        />
      )}
      {tasksFocus && (
        <TasksPanel
          focus={tasksFocus}
          onFocus={(taskId) => showTasks(taskId, false)}
          onClose={closeTasks}
          onOpenMessage={(conversationId, messageId) => {
            setInfoFor(null)
            navigate(`/chat/${conversationId}`, { replace: !!id, state: { fromList: true, jump: messageId } })
          }}
        />
      )}
      {noticeDue && <Welcome />}
    </div>
  )
}
