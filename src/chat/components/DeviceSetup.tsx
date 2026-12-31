import { useEffect, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { BatteryWarning, Bell, BellOff, BellRing, Check, ChevronDown, MapPin, MapPinOff, Smartphone } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { api } from '../lib/api'
import { enablePush, phoneBrand, promptInstall, useDevice, type PhoneBrand } from '../lib/push'
import { reportDevice } from '../lib/setup'
import { useChat } from '../lib/store'
import { LocationSteps } from '../../location/LocationHelp'
import { LOCATION_ENABLED, allowLocation, useLocationState } from '../../location/tracker'
import { t } from '../i18n'
import { Rich } from './bits'

function Row({ icon, title, done, children }: { icon: ReactNode; title: string; done: boolean; children: ReactNode }) {
  return (
    <section className="flex gap-3 px-4 py-4 border-b border-[#e9edef]">
      <div className={`h-10 w-10 shrink-0 rounded-full flex items-center justify-center ${done ? 'bg-[#d9fdd3] text-[#008069]' : 'bg-[#f0f2f5] text-[#54656f]'}`}>
        {done ? <Check size={20} /> : icon}
      </div>
      <div className="min-w-0 flex-1">
        <h3 className="text-[15px] font-medium text-[#111b21]">{title}</h3>
        <div className="mt-0.5 text-[13px] leading-5 text-[#667781]">{children}</div>
      </div>
    </section>
  )
}

function Action({ children, onClick, busy }: { children: ReactNode; onClick: () => void; busy?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="mt-2 rounded-full bg-[#00a884] text-white px-5 h-9 text-sm font-medium disabled:opacity-60"
    >
      {children}
    </button>
  )
}

const BATTERY: Record<Exclude<PhoneBrand, null>, { name: string; steps: string[] }> = {
  xiaomi: {
    name: 'Xiaomi / Redmi / POCO',
    steps: ['Settings → Apps → Manage apps → Chrome', 'Battery saver → No restrictions', 'Autostart → On'],
  },
  realme: {
    name: 'realme',
    steps: ['Settings → Battery → More settings → Optimise battery use', 'Chrome → Don\'t optimise', 'Settings → Apps → Auto launch → Chrome → On'],
  },
  oppo: {
    name: 'OPPO',
    steps: ['Settings → Battery → More settings → Optimise battery use', 'Chrome → Don\'t optimise', 'Settings → Apps → Auto launch → Chrome → On'],
  },
  vivo: {
    name: 'vivo / iQOO',
    steps: ['Settings → Battery → Background power consumption management', 'Chrome → Don\'t restrict background power usage', 'Settings → Apps → Autostart → Chrome → On'],
  },
  oneplus: {
    name: 'OnePlus',
    steps: ['Settings → Battery → Battery optimisation', 'Chrome → Don\'t optimise'],
  },
  samsung: {
    name: 'Samsung',
    steps: ['Settings → Apps → Chrome → Battery', 'Choose Unrestricted'],
  },
}

/** The steps themselves: install the app, turn on notifications, test them, and what to do when a phone holds them back. */
export function SetupSteps({ me, vapid, active }: { me: string | null; vapid: string | null; active: boolean }) {
  const d = useDevice()
  const [busy, setBusy] = useState(false)
  const [brand, setBrand] = useState<PhoneBrand>(null)
  const [showBattery, setShowBattery] = useState(false)
  const [failed, setFailed] = useState<null | 'brave' | 'service'>(null)
  const [asked, setAsked] = useState<null | 'ask' | 'yes' | 'no'>(null)
  const loc = useLocationState()

  useEffect(() => {
    if (!active || d.platform !== 'android') return
    let alive = true
    void phoneBrand().then((b) => { if (alive) setBrand(b) })
    return () => { alive = false }
  }, [active, d.platform])

  const turnOn = async () => {
    if (!me) return
    setBusy(true)
    const result = await enablePush(me, vapid)
    setBusy(false)
    setFailed(result === 'failed-brave' ? 'brave' : result === 'failed' ? 'service' : null)
    if (result === 'on') toast.success(t('Notifications are on for this device'))
    else if (result === 'blocked') toast.error(t('Notifications are blocked in this browser. See the steps below.'))
    else if (result === 'failed' || result === 'failed-brave') toast.error(t('Could not turn on notifications. See the steps below.'))
    void reportDevice(me, result === 'on' ? {} : { problem: result })
  }

  const test = async () => {
    setBusy(true)
    try {
      const devices = await api.pushTest()
      if (devices > 0) {
        toast.success(t('Test sent. It should arrive in a few seconds.'))
        setAsked('ask')
      } else toast.error(t('This device is not registered yet. Tap "Turn on" first.'))
    } catch (e) {
      toast.error(t((e as Error).message))
    }
    setBusy(false)
  }

  const answer = (a: 'yes' | 'no') => {
    setAsked(a)
    if (a === 'no') setShowBattery(true)
    if (me) void reportDevice(me, { test: a })
  }

  const notificationsOn = d.permission === 'granted' && d.subscribed
  const help = notificationsOn ? null : failed
  const brands = brand ? [brand] : (Object.keys(BATTERY) as Exclude<PhoneBrand, null>[])

  return (
    <>
      <Row icon={<Smartphone size={20} />} title={t('App on your home screen')} done={d.installed || d.justInstalled}>
        {d.installed ? (
          <p>{t('Installed. You are using the app.')}</p>
        ) : d.justInstalled ? (
          <p>{t('Installed. Now close this page and open Hagerstone from your home screen.')}</p>
        ) : d.canInstall ? (
          <>
            <p>{t('Opens like a normal app, with its own icon and an unread count.')}</p>
            <Action onClick={() => void promptInstall()}>{t('Install app')}</Action>
          </>
        ) : d.platform === 'ios' ? (
          <ol className="list-decimal pl-4 space-y-0.5">
            <li><Rich text="Tap the **Share** button (the square with an arrow) in Safari." /></li>
            <li><Rich text="Choose **Add to Home Screen**, then **Add**." /></li>
            <li><Rich text="Open **Hagerstone** from your home screen and come back to this page." /></li>
          </ol>
        ) : d.platform === 'android' ? (
          <p><Rich text="Open the browser menu (**⋮**) and choose **Add to Home screen** or **Install app**." /></p>
        ) : (
          <p>{t('Optional on a computer. In Chrome or Edge, use the install icon at the right end of the address bar.')}</p>
        )}
      </Row>

      <Row icon={d.permission === 'denied' ? <BellOff size={20} /> : <Bell size={20} />} title={t('Notifications')} done={notificationsOn}>
        {!vapid ? (
          <p>{t('Not available yet.')}</p>
        ) : d.needsInstall ? (
          <p>{t('On iPhone and iPad, notifications work only in the home screen app. Do the step above first, then open the app and return here.')}</p>
        ) : !d.supported ? (
          <p>{t('This browser cannot show notifications. Please use Chrome.')}</p>
        ) : d.permission === 'denied' ? (
          <>
            <p>{t('Notifications are blocked for the Hub on this device. To allow them:')}</p>
            <ol className="list-decimal pl-4 mt-1 space-y-0.5">
              {d.installed && d.platform === 'android' ? (
                <li>{t('Phone Settings → Apps → Hagerstone → Notifications → Allow.')}</li>
              ) : (
                <li>{t('Tap the icon to the left of the address (lock or sliders) → Notifications → Allow.')}</li>
              )}
              <li>{t('Reload this page.')}</li>
            </ol>
          </>
        ) : notificationsOn ? (
          <>
            <p>{t('On for this device. Muted chats stay quiet unless you are mentioned.')}</p>
            <Action onClick={() => void test()} busy={busy}>{t('Send me a test')}</Action>
            {asked === 'ask' && (
              <div className="mt-3 rounded-lg bg-[#f0f2f5] px-3 py-2 text-[#111b21]" data-testid="test-arrived">
                <p className="font-medium">{t('Did the test notification arrive?')}</p>
                <div className="mt-2 flex gap-2">
                  <button type="button" onClick={() => answer('yes')} className="rounded-full bg-[#00a884] text-white px-5 h-9 text-sm font-medium">{t('Yes')}</button>
                  <button type="button" onClick={() => answer('no')} className="rounded-full border border-[#d1d7db] bg-white px-5 h-9 text-sm font-medium">{t('No')}</button>
                </div>
              </div>
            )}
            {asked === 'yes' && <p className="mt-2 font-medium text-[#008069]">{t('This device is ready.')}</p>}
            {asked === 'no' && (
              <div className="mt-3 rounded-lg bg-[#fff4e5] text-[#5f4b1e] px-3 py-2" data-testid="test-help">
                <ol className="list-decimal pl-4 space-y-0.5">
                  <li>{t('Pull down the notification shade: it may have arrived without a sound.')}</li>
                  <li>{t('Switch off Do Not Disturb or Focus.')}</li>
                  {d.platform === 'android' && <li>{t('Phone Settings → Apps → Chrome → Notifications → Allow.')}</li>}
                  {d.platform === 'android' && <li>{t('Follow the battery steps below, then send the test again.')}</li>}
                  {d.platform === 'ios' && <li>{t('iPhone Settings → Notifications → Hagerstone → Allow Notifications.')}</li>}
                </ol>
              </div>
            )}
          </>
        ) : (
          <>
            <p>{t('Get a notification for new messages, even when the Hub is closed.')}</p>
            <Action onClick={() => void turnOn()} busy={busy}><span className="inline-flex items-center gap-1.5"><BellRing size={15} /> {t('Turn on')}</span></Action>
            {help === 'brave' && (
              <div className="mt-3 rounded-lg bg-[#fff4e5] text-[#5f4b1e] px-3 py-2" data-testid="push-help">
                <p className="font-medium">{t('The Brave browser is blocking notifications on this phone.')}</p>
                <ol className="list-decimal pl-4 mt-1 space-y-0.5">
                  <li>{t('Easiest: open hub.hagerstone.com in Chrome and install the app from there.')}</li>
                  <li>{t('Or in Brave: Settings → Privacy → turn on "Use Google services for push messaging", then close the app fully and open it again.')}</li>
                </ol>
              </div>
            )}
            {help === 'service' && (
              <div className="mt-3 rounded-lg bg-[#fff4e5] text-[#5f4b1e] px-3 py-2" data-testid="push-help">
                <p className="font-medium">{t('This phone could not finish the last step on this network. Chat keeps trying by itself. To finish now:')}</p>
                <ol className="list-decimal pl-4 mt-1 space-y-0.5">
                  <li>{t('Switch Wi-Fi off, tap Turn on using mobile data, then switch Wi-Fi back on. This is needed only once.')}</li>
                  <li>{t('Switch off any VPN, ad blocker or Private DNS on this device.')}</li>
                  <li>{t('Update Chrome and Google Play services in the Play Store, then restart the phone.')}</li>
                  <li>{t('Using another browser? Open hub.hagerstone.com in Chrome and install the app from there.')}</li>
                </ol>
              </div>
            )}
          </>
        )}
      </Row>

      {LOCATION_ENABLED && loc.phase !== 'idle' && loc.phase !== 'off' && (
        <Row icon={loc.phase === 'denied' ? <MapPinOff size={20} /> : <MapPin size={20} />} title={t('Location')} done={loc.phase === 'on' && !!loc.lastSentAt}>
          {loc.phase === 'on' ? (
            <p>
              {loc.lastSentAt ? `${t('On while the Hub is open')}${loc.site ? ` · ${loc.site === 'Outside' ? t('not at a company site') : loc.site}` : ''}` : t('Finding your location…')}
              {loc.lastSentAt && loc.accuracy != null ? ` · ${t('exact to about {n} m', { n: Math.max(1, Math.round(loc.accuracy)) })}` : ''}
            </p>
          ) : loc.phase === 'denied' ? (
            <>
              <p className="mb-2">{t('Location is switched off for the Hub on this device. To switch it on:')}</p>
              <LocationSteps />
            </>
          ) : loc.phase === 'unsupported' ? (
            <p>{t('This browser cannot share location. Please use Chrome.')}</p>
          ) : (
            <>
              <p>{t('The Hub shares your location with the company while it is open on your screen.')}</p>
              <Action onClick={() => void allowLocation()}>{t('Allow location')}</Action>
            </>
          )}
        </Row>
      )}

      {d.platform === 'android' && (
        <section className="px-4 py-3">
          <button
            type="button"
            onClick={() => setShowBattery((v) => !v)}
            aria-expanded={showBattery}
            className="w-full flex items-center gap-3 text-left"
          >
            <span className="h-10 w-10 shrink-0 rounded-full bg-[#f0f2f5] text-[#54656f] flex items-center justify-center"><BatteryWarning size={20} /></span>
            <span className="flex-1 text-[15px] font-medium text-[#111b21]">{t('Notifications come late or not at all?')}</span>
            <ChevronDown size={18} className={`text-[#54656f] transition-transform ${showBattery ? 'rotate-180' : ''}`} />
          </button>
          {showBattery && (
            <div className="pl-[52px] pt-2 text-[13px] leading-5 text-[#667781]">
              <p>{t('Many phones stop apps in the background to save battery. Notifications come through Chrome, so allow Chrome to run in the background:')}</p>
              {brands.map((b) => (
                <div key={b} className="mt-2">
                  <p className="font-medium text-[#111b21]">{BATTERY[b].name}</p>
                  <ol className="list-decimal pl-4">
                    {BATTERY[b].steps.map((s) => <li key={s}>{s}</li>)}
                  </ol>
                </div>
              ))}
              <p className="mt-2">{t('Menu names differ a little between models. Then send yourself a test above.')}</p>
            </div>
          )}
        </section>
      )}
    </>
  )
}

/** "Set up this device" from inside chat. */
export function DeviceSetup({ open, onClose }: { open: boolean; onClose: () => void }) {
  const me = useChat((s) => s.me)
  const vapid = useChat((s) => s.boot?.vapid_public_key ?? null)
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-3 shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Set up this device')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80">{t('So you never miss a message')}</DialogDescription>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <SetupSteps me={me} vapid={vapid} active={open} />
        </div>
        <div className="px-4 py-3 border-t border-[#e9edef] flex justify-end shrink-0">
          <button type="button" onClick={onClose} className="rounded-full px-5 h-9 text-sm font-medium text-[#008069] hover:bg-[#f0f2f5]">{t('Done')}</button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
