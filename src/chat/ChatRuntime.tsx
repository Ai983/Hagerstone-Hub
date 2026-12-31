import { lazy, Suspense, useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { onBeforeSignOut, useAuth } from '../hooks/useAuth'
import { useAccess } from './access'
import { CHAT_ENABLED } from './config'
import { t } from './i18n'
import { conversationTitle, personName, previewText } from './lib/format'
import { useCall } from './lib/call'
import { forgetPush, initDevice, setBadge } from './lib/push'
import { startSetup, stopSetup, useDeviceReport, useSetupInfo } from './lib/setup'
import { watchForNewVersion } from './lib/version'
import { getChatState, onIncomingMessage, startChat, stopChat, totalUnread, useChat } from './lib/store'

// The call screen is downloaded only when a call starts or rings.
const CallOverlay = lazy(() => import('./components/CallOverlay'))

// A tap on a notification is passed on by the worker as a message to the open Hub page. It can
// arrive in the first moment after the page loads, before the server has said whether this person
// has chat (see access.ts), so it is kept here until the chat runtime below is ready to act on it.
let tappedChat: string | null = null
let showTapped: ((url: string) => void) | null = null
if (CHAT_ENABLED && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
    const d = e.data as { type?: string; url?: string } | null
    if (d?.type !== 'chat:open' || typeof d.url !== 'string' || !d.url.startsWith('/chat')) return
    if (showTapped) showTapped(d.url)
    else tappedChat = d.url
  })
}

/**
 * Mounted once for the whole Hub (see App.tsx). Keeps the chat connection open
 * on every page so the unread count, new-message pop-ups and calls work everywhere,
 * not only on the chat screen. Renders nothing, except the call screen during a call.
 *
 * While chat is switched off (VITE_CHAT_ENABLED is not "true") this does nothing at all:
 * no hook runs, so the Hub behaves exactly as it did before chat existed.
 * It also stays out of the sign-in page.
 *
 * With chat switched on in the build, the server still decides per person (see access.ts).
 * For a person it says "no" to, nothing below starts: no connection, no install-as-app,
 * no notification worker, no new-version check.
 */
export function ChatRuntime() {
  const { pathname } = useLocation()
  if (!CHAT_ENABLED || pathname === '/login') return null
  return <Gate />
}

function Gate() {
  const access = useAccess()
  if (access.chat) return <Runtime />
  return access.setup ? <SetupRuntime /> : null
}

/**
 * Chat is still locked for this person, but the phone can be made ready (see SetupPage):
 * install-as-app and notifications work, and nothing else starts. No connection, no messages.
 */
function SetupRuntime() {
  const navigate = useNavigate()
  const { me } = useSetupInfo()
  useEffect(() => {
    initDevice()
    watchForNewVersion()
    void startSetup()
    return () => stopSetup()
  }, [])
  useDeviceReport(me)
  useEffect(() => {
    showTapped = (url) => navigate(url)
    if (tappedChat) {
      navigate(tappedChat)
      tappedChat = null
    }
    return () => { showTapped = null }
  }, [navigate])
  useEffect(() => onBeforeSignOut(forgetPush), [])
  return null
}

function Runtime() {
  const { employee, status } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const onChatPage = useRef(false)
  useEffect(() => {
    onChatPage.current = location.pathname.startsWith('/chat')
  }, [location.pathname])
  const unread = useChat(totalUnread)

  // Install-as-app, the notification worker and the new-version check (each starts once).
  useEffect(() => {
    initDevice()
    watchForNewVersion()
  }, [])

  const employeeId = employee?.id
  useDeviceReport(status === 'ready' ? employeeId : null)
  const authUserId = employee?.auth_user_id
  useEffect(() => {
    if (status === 'ready' && employeeId && authUserId) void startChat(employeeId, authUserId)
    else if (status === 'anon' || status === 'no-profile') stopChat()
  }, [status, employeeId, authUserId])

  // Signing out sends the person to /login, where this piece is not mounted: close the connection.
  useEffect(() => () => stopChat(), [])

  // A small pop-up for a new message while the person is elsewhere in the Hub.
  useEffect(() => {
    onIncomingMessage((m, c) => {
      if (onChatPage.current && document.visibilityState === 'visible') return // the chat list already shows it
      const s = getChatState()
      const me = s.me ?? ''
      const mentioned = m.mention_all || m.mentions.includes(me)
      const muted = !!c.muted_until && new Date(c.muted_until).getTime() > Date.now()
      if (muted && !mentioned) return
      const title = conversationTitle(c, s.people, me)
      const who = c.type === 'group' && c.origin !== 'bot' ? `${m.bot ?? personName(s.people, m.sender_id)}: ` : ''
      toast(title, {
        description: (who + previewText(m, me)).slice(0, 140),
        action: { label: t('Open'), onClick: () => navigate(`/chat/${c.id}`) },
        duration: 6000,
      })
    })
    return () => onIncomingMessage(null)
  }, [navigate])

  // The state of the live connection, readable from outside the app
  // (<html data-chat="online">): used by the automated tests and handy when checking a complaint.
  const connection = useChat((s) => s.connection)
  useEffect(() => {
    document.documentElement.dataset.chat = connection
    return () => { delete document.documentElement.dataset.chat }
  }, [connection])

  // Unread count in the browser tab, like "(3) Hagerstone Hub".
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\)\s*/, '')
    document.title = unread > 0 ? `(${unread > 99 ? '99+' : unread}) ${base}` : base
    setBadge(unread) // the number on the installed app's icon
  }, [unread, location.pathname])

  // Tapping a notification while the Hub is already open: the worker tells us which chat to show.
  useEffect(() => {
    showTapped = (url) => navigate(url)
    if (tappedChat) {
      navigate(tappedChat) // tapped while the page was still starting
      tappedChat = null
    }
    return () => { showTapped = null }
  }, [navigate])

  // Signing out takes this device off the person's notification list first.
  useEffect(() => onBeforeSignOut(forgetPush), [])

  // A call (ringing, going on, or just ended) is shown on whatever Hub page the person is on.
  // <html data-call="active"> tells the automated tests where a call stands.
  const callPhase = useCall((s) => s.phase)
  useEffect(() => {
    document.documentElement.dataset.call = callPhase
    return () => { delete document.documentElement.dataset.call }
  }, [callPhase])

  if (callPhase === 'idle') return null
  return (
    <Suspense fallback={null}>
      <CallOverlay />
    </Suspense>
  )
}
