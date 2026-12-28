import { useState } from 'react'
import { toast } from 'sonner'
import { MapPinOff } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { useAccess } from '../chat/access'
import { t } from '../chat/i18n'
import { useDevice } from '../chat/lib/push'
import { LOCATION_ENABLED, retryLocation, useLocationState } from './tracker'

/** Tests keep the location cards out of their way with this (sessionStorage). There is no button for it. */
export const HIDE_KEY = 'hs.loc.hide'
const hiddenForTests = () => {
  try {
    return sessionStorage.getItem(HIDE_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * How to switch location back on, for the device in the person's hand.
 * A web page cannot ask a second time once location was refused, so the person has to
 * allow it in the phone's or the browser's settings. "Try again" checks whether it worked.
 */
export function LocationSteps({ onFixed }: { onFixed?: () => void }) {
  const d = useDevice()
  const [busy, setBusy] = useState(false)

  const steps =
    d.platform === 'ios'
      ? [
          t('Open the iPhone Settings → Privacy & Security → Location Services, and switch it on.'),
          t('In the same list tap Safari Websites, choose While Using the App, and switch on Precise Location.'),
          t('Close this app fully and open it again. When the iPhone asks, tap Allow.'),
        ]
      : d.platform === 'android'
        ? [
            t('Swipe down from the top of the phone and check that Location is switched on.'),
            d.installed
              ? t('Press and hold the Hagerstone icon on the home screen, tap App info, then Site settings (or Permissions).')
              : t('Tap the icon to the left of the address (lock or sliders), then Permissions.'),
            t('Tap Location and choose Allow.'),
            t('Come back here and tap Try again.'),
          ]
        : [
            t('Click the icon to the left of the address (lock or sliders).'),
            t('Set Location to Allow.'),
            t('Click Try again.'),
          ]

  const again = async () => {
    setBusy(true)
    try {
      if (await retryLocation()) {
        toast.success(t('Location is on'))
        onFixed?.()
      } else {
        toast.error(t('Location is still off. Please follow the steps.'))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="location-steps">
      <ol className="list-decimal pl-5 space-y-1.5 text-[14px] leading-5 text-[#3b4a54]">
        {steps.map((s) => <li key={s}>{s}</li>)}
      </ol>
      {d.platform === 'ios' && (
        <p className="mt-2 text-[13px] leading-5 text-[#667781]">{t('To be asked less often: Settings → Apps → Safari → Location → Allow.')}</p>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void again()}
        className="mt-3 rounded-full bg-[#00a884] text-white px-5 h-10 text-sm font-medium disabled:opacity-60"
      >
        {busy ? t('Checking…') : t('Try again')}
      </button>
    </div>
  )
}

/**
 * The red "Location is off" bar. It stays until location works again (it cannot be closed),
 * and opens the steps for this device.
 *   in the chat page: a full-width bar above the chat (ChatPage puts it there)
 *   on every other Hub page: a small pill that floats under the page's top bar
 */
export function LocationOffBar({ floating = false }: { floating?: boolean }) {
  const access = useAccess()
  const { phase } = useLocationState()
  const [open, setOpen] = useState(false)

  if (!LOCATION_ENABLED || !access.location || phase !== 'denied' || hiddenForTests()) {
    return null
  }

  const sheet = (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="hs-card p-0 gap-0 max-w-sm w-[calc(100vw-24px)] max-h-[90dvh] overflow-y-auto rounded-2xl">
        <div className="px-5 pt-5 pb-5">
          <div className="flex items-center gap-3 pr-8">
            <span className="h-10 w-10 shrink-0 rounded-full bg-red-50 text-red-600 flex items-center justify-center"><MapPinOff size={20} /></span>
            <DialogTitle className="text-[16px] font-semibold text-[#111b21]">{t('Turn location on')}</DialogTitle>
          </div>
          <DialogDescription className="mt-2 mb-3 text-[13px] leading-5 text-[#667781]">
            {t('The company expects location to be on while you use the Hub. This device has it switched off for the Hub. It takes a minute to switch on, and you will not be asked again.')}
          </DialogDescription>
          <LocationSteps onFixed={() => setOpen(false)} />
        </div>
      </DialogContent>
    </Dialog>
  )

  if (floating) {
    return (
      <>
        <div className="fixed inset-x-0 z-[55] flex justify-center pointer-events-none top-[calc(env(safe-area-inset-top,0px)+64px)]">
          <button
            type="button"
            data-testid="location-off"
            onClick={() => setOpen(true)}
            className="pointer-events-auto flex items-center gap-2 rounded-full bg-red-600 text-white shadow-lg pl-3 pr-1.5 h-9 text-[13px] font-medium"
          >
            <MapPinOff size={15} className="shrink-0" />
            <span>{t('Location is off')}</span>
            <span className="rounded-full bg-white text-red-700 px-3 h-6 flex items-center text-[12.5px]">{t('Turn on')}</span>
          </button>
        </div>
        {sheet}
      </>
    )
  }
  return (
    <>
      <button
        type="button"
        data-testid="location-off"
        onClick={() => setOpen(true)}
        className="w-full shrink-0 flex items-center gap-2 bg-red-600 text-white px-3 h-9 text-[13px] font-medium text-left"
      >
        <MapPinOff size={15} className="shrink-0" />
        <span className="flex-1 min-w-0 truncate">{t('Location is off')}</span>
        <span className="shrink-0 rounded-full bg-white text-red-700 px-3 h-6 flex items-center text-[12.5px]">{t('Turn on')}</span>
      </button>
      {sheet}
    </>
  )
}
