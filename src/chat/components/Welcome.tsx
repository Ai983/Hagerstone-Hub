import { useState } from 'react'
import { toast } from 'sonner'
import { Bot, MapPin, MessagesSquare, ShieldCheck } from 'lucide-react'
import { LOCATION_ENABLED } from '../../location/tracker'
import { acceptNotice } from '../lib/store'
import { t } from '../i18n'

/**
 * Shown once, the first time a person opens chat: what kind of place this is.
 * It cannot be skipped; the answer is stored with the time on the server.
 */
export function Welcome() {
  const [busy, setBusy] = useState(false)

  const points = [
    {
      icon: <MessagesSquare size={20} />,
      text: 'This is the company\'s work chat. Messages and files are kept on the company\'s own server as a company record.',
    },
    {
      icon: <ShieldCheck size={20} />,
      text: 'Chat admins can moderate groups. A private chat can be opened by a super admin only with a written reason, and every such access is logged.',
    },
    {
      icon: <Bot size={20} />,
      text: 'Chat content may be used to improve the company\'s own AI tools.',
    },
    ...(LOCATION_ENABLED
      ? [{ icon: <MapPin size={20} />, text: 'While the Hub is open on your screen, your location is shared with the company.' }]
      : []),
  ]

  const accept = async () => {
    setBusy(true)
    try {
      await acceptNotice()
    } catch (e) {
      toast.error(t((e as Error).message))
      setBusy(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/40 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="chat-welcome-title">
      <div className="w-full sm:max-w-md bg-white rounded-t-2xl sm:rounded-2xl shadow-xl overflow-hidden">
        <div className="bg-[#008069] text-white px-5 py-4">
          <h2 id="chat-welcome-title" className="text-[19px] font-medium">{t('Welcome to Hagerstone Chat')}</h2>
          <p className="text-[13px] text-white/85">{t('Please read this once before you start.')}</p>
        </div>
        <ul className="px-5 py-4 space-y-3.5">
          {points.map((p) => (
            <li key={p.text} className="flex gap-3">
              <span className="h-9 w-9 shrink-0 rounded-full bg-[#f0f2f5] text-[#008069] flex items-center justify-center">{p.icon}</span>
              <span className="text-[14px] leading-5 text-[#111b21] pt-0.5">{t(p.text)}</span>
            </li>
          ))}
        </ul>
        <div className="px-5 pb-5">
          <button type="button" onClick={() => void accept()} disabled={busy} className="w-full rounded-full bg-[#00a884] text-white h-11 text-[15px] font-medium disabled:opacity-60">
            {t('I understand')}
          </button>
        </div>
      </div>
    </div>
  )
}
