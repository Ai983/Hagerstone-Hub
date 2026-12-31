import { useNavigate } from 'react-router-dom'
import { ChevronRight, Smartphone } from 'lucide-react'
import { useAccess } from '../access'
import { t, useLang } from '../i18n'
import { useDevice } from '../lib/push'
import { deviceReady } from '../lib/setup'

/** The strip at the very top of the Hub while phones are being made ready. Gone once this device is. */
export function SetupBanner() {
  const access = useAccess()
  const d = useDevice()
  const navigate = useNavigate()
  useLang()
  if (!access.setup || deviceReady(d)) return null
  return (
    <button
      type="button"
      data-testid="setup-banner"
      onClick={() => navigate('/chat')}
      className="relative z-20 w-full bg-[#008069] text-white text-left"
    >
      <span className="max-w-5xl mx-auto flex items-center gap-3 px-4 sm:px-6 py-3">
        <Smartphone size={22} className="shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium leading-tight">{t('Put Hagerstone on your phone')}</span>
          <span className="block text-xs text-white/85 leading-snug mt-0.5">{t('Install the app and turn on notifications. It takes two minutes.')}</span>
        </span>
        <span className="shrink-0 inline-flex items-center rounded-full bg-white text-[#008069] pl-4 pr-2.5 h-9 text-sm font-medium">{t('Start')} <ChevronRight size={17} /></span>
      </span>
    </button>
  )
}
