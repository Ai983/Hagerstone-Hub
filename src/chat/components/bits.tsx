import { AlertCircle, Bot, Check, CheckCheck, Clock, Megaphone, Users } from 'lucide-react'
import { colorFor, initials } from '../lib/format'
import type { Conversation, TickState } from '../types'
import { t } from '../i18n'

/** A translated sentence in which **words** are shown bold. */
export function Rich({ text, vars }: { text: string; vars?: Record<string, string | number> }) {
  const parts = t(text, vars).split('**')
  return <>{parts.map((p, i) => (i % 2 ? <b key={i}>{p}</b> : p))}</>
}

/** Round picture: initials for a person, an icon for a group. */
export function Avatar({ id, name, size = 48, group, announce, bot }: {
  id: string | null | undefined
  name: string
  size?: number
  group?: boolean
  announce?: boolean
  bot?: boolean
}) {
  const Icon = bot ? Bot : announce ? Megaphone : Users
  return (
    <div
      aria-hidden
      className="rounded-full flex items-center justify-center text-white font-medium shrink-0 select-none"
      style={{ width: size, height: size, background: bot ? '#008069' : group ? '#8696a0' : colorFor(id), fontSize: size * 0.38 }}
    >
      {group ? <Icon size={size * 0.5} /> : initials(name)}
    </div>
  )
}

export function ConversationAvatar({ conv, title, size }: { conv: Conversation; title: string; size?: number }) {
  return (
    <Avatar
      id={conv.type === 'dm' ? conv.other_id : conv.id}
      name={title}
      size={size}
      group={conv.type === 'group'}
      announce={conv.origin === 'auto_company'}
      bot={conv.origin === 'bot'}
    />
  )
}

const TICK_LABEL: Record<TickState, string> = {
  sending: 'Sending', failed: 'Not sent', sent: 'Sent', delivered: 'Delivered', read: 'Read',
}

/** Clock, one grey tick, two grey ticks, two blue ticks. */
export function Ticks({ state, size = 16, onDark = false }: {
  state: TickState
  size?: number
  /** Drawn over a photo: grey would not show, so the not-yet-read ticks are white. */
  onDark?: boolean
}) {
  const label = TICK_LABEL[state]
  const grey = onDark ? 'text-white' : 'text-[#8696a0]'
  if (state === 'sending') return <Clock size={size - 3} className={grey} aria-label={label} />
  if (state === 'failed') return <AlertCircle size={size - 2} className="text-red-500" aria-label={label} />
  if (state === 'sent') return <Check size={size} className={grey} aria-label={label} />
  return <CheckCheck size={size} className={state === 'read' ? 'text-[#53bdeb]' : grey} aria-label={label} />
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <div
      role="status"
      aria-label={t('Loading')}
      className={`h-5 w-5 rounded-full border-2 border-[#00a884] border-t-transparent animate-spin ${className}`}
    />
  )
}

/** Round icon button used in the chat headers. */
export function IconButton({ label, onClick, children, className = '' }: {
  label: string
  onClick?: () => void
  children: React.ReactNode
  className?: string
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`h-10 w-10 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5 active:bg-black/10 transition-colors ${className}`}
    >
      {children}
    </button>
  )
}
