import { useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, CheckCircle2, Languages, Lock, Smartphone } from 'lucide-react'
import { setLang, t, useLang } from '../i18n'
import { useDevice } from '../lib/push'
import { deviceReady, startSetup, useSetupInfo } from '../lib/setup'
import { SetupSteps } from './DeviceSetup'
import { Spinner } from './bits'

/**
 * What a person sees at /chat while chat is still locked for them: put the app on the
 * phone, turn on notifications, send a test. The installed app opens here too, and turns
 * into chat by itself on the day chat is opened.
 */
export function SetupPage() {
  const navigate = useNavigate()
  const lang = useLang()
  const d = useDevice()
  const { me, vapid, failed } = useSetupInfo()
  const ready = deviceReady(d)

  useEffect(() => { window.scrollTo(0, 0) }, [])

  return (
    <div key={lang} lang={lang} className="min-h-[100dvh] bg-[#f0f2f5] text-[#111b21]" data-testid="setup-page">
      <header className="bg-[#008069] text-white">
        <div className="mx-auto max-w-md px-3 py-3 flex items-center gap-2">
          <button type="button" aria-label={t('Back to Hub')} onClick={() => navigate('/dashboard')} className="h-10 w-10 shrink-0 rounded-full flex items-center justify-center hover:bg-white/10"><ArrowLeft size={22} /></button>
          <div className="min-w-0 flex-1">
            <h1 className="text-[18px] font-medium leading-tight">{t('Get your phone ready')}</h1>
            <p className="text-xs text-white/85">{t('Two steps, about two minutes')}</p>
          </div>
          <button type="button" onClick={() => setLang(lang === 'hi' ? 'en' : 'hi')} className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3 h-9 text-sm font-medium">
            <Languages size={16} /> {lang === 'hi' ? 'English' : 'हिंदी'}
          </button>
        </div>
      </header>

      <main className="mx-auto max-w-md sm:py-4 pb-8 space-y-3">
        {ready ? (
          <div className="flex gap-3 bg-[#d9fdd3] px-4 py-3 sm:rounded-xl" data-testid="setup-ready">
            <CheckCircle2 size={22} className="shrink-0 text-[#008069]" />
            <div className="text-[14px] leading-5">
              <p className="font-medium">{t('This device is ready.')}</p>
              <p className="text-[#3b4a54]">{t('Send yourself a test below to be sure. Nothing else to do until chat opens.')}</p>
            </div>
          </div>
        ) : d.platform === 'desktop' ? (
          <div className="flex gap-3 bg-[#fff4e5] px-4 py-3 sm:rounded-xl" data-testid="setup-use-phone">
            <Smartphone size={22} className="shrink-0 text-[#9a5b00]" />
            <p className="text-[14px] leading-5">{t('Please do this on your phone: open hub.hagerstone.com in Chrome (Android) or Safari (iPhone) and sign in.')}</p>
          </div>
        ) : null}

        <div className="bg-white sm:rounded-xl overflow-hidden shadow-sm">
          {me ? <SetupSteps me={me} vapid={vapid} active /> : failed ? (
            <div className="p-6 text-center">
              <p className="text-sm text-[#667781]">{t('Check your internet connection.')}</p>
              <button type="button" onClick={() => void startSetup()} className="mt-3 rounded-full bg-[#00a884] text-white px-6 h-10 text-sm font-medium">{t('Try again')}</button>
            </div>
          ) : <div className="flex justify-center py-10"><Spinner /></div>}
        </div>

        <div className="flex gap-3 bg-white px-4 py-4 sm:rounded-xl shadow-sm" data-testid="setup-locked">
          <span className="h-10 w-10 shrink-0 rounded-full bg-[#f0f2f5] text-[#54656f] flex items-center justify-center"><Lock size={19} /></span>
          <div>
            <h2 className="text-[15px] font-medium">{t('Chat is not open yet')}</h2>
            <p className="mt-0.5 text-[13px] leading-5 text-[#667781]">{t('Hagerstone Chat will open soon. When it does, your chats appear here in this same app. You do not have to install anything again.')}</p>
          </div>
        </div>
      </main>
    </div>
  )
}
