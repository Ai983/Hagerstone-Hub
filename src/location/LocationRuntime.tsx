import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { MapPin, MapPinOff, X } from 'lucide-react'
import { useAuth } from '../hooks/useAuth'
import { LOCATION_ENABLED, allowLocation, startLocation, stopLocation, useLocationState } from './tracker'
import { useAccess } from '../chat/access'
import { t } from '../chat/i18n'

const HIDE_KEY = 'hs.loc.hide'

/**
 * Mounted once for the whole Hub (see App.tsx), so location is shared on every
 * Hub page and not only on one screen. Shows a card only twice: the first time
 * (what is shared, with an "Allow" button) and when location is blocked.
 *
 * Does nothing at all unless VITE_HUB_LOCATION is "true", and stays off the sign-in page.
 * The server also decides per person (see chat/access.ts): for a person it says "no" to,
 * no notice is shown and no location is read or sent.
 */
export function LocationRuntime() {
  const { pathname } = useLocation()
  if (!LOCATION_ENABLED || pathname === '/login') return null
  return <Runtime />
}

function Runtime() {
  const { status } = useAuth()
  const access = useAccess()
  const { phase } = useLocationState()
  const [hidden, setHidden] = useState(() => sessionStorage.getItem(HIDE_KEY) === '1')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (status === 'ready' && access.location) void startLocation()
    else if (status === 'anon' || status === 'no-profile' || !access.location) stopLocation()
  }, [status, access.location])
  useEffect(() => () => stopLocation(), [])

  if (hidden || (phase !== 'notice' && phase !== 'denied')) return null

  const hide = () => {
    sessionStorage.setItem(HIDE_KEY, '1')
    setHidden(true)
  }

  return (
    <div className="fixed inset-x-0 top-0 z-[60] flex justify-center p-3 pointer-events-none" role="region" aria-label={t('Location')}>
      <div className="pointer-events-auto w-full max-w-md rounded-2xl bg-white shadow-xl border border-stone-200 p-4 flex gap-3">
        <div className={`h-10 w-10 shrink-0 rounded-full flex items-center justify-center ${phase === 'denied' ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-700'}`}>
          {phase === 'denied' ? <MapPinOff size={20} /> : <MapPin size={20} />}
        </div>
        <div className="min-w-0 flex-1">
          {phase === 'notice' ? (
            <>
              <p className="text-[15px] font-semibold text-stone-900">{t('Location while the Hub is open')}</p>
              <p className="mt-0.5 text-[13px] leading-5 text-stone-600">
                {t('The Hub shares your location with the company while it is open on your screen. It stops when you close the Hub or switch to another app.')}
              </p>
              <div className="mt-3 flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true)
                    void allowLocation().finally(() => setBusy(false))
                  }}
                  className="rounded-full bg-emerald-600 text-white px-5 h-9 text-sm font-medium disabled:opacity-60"
                >
                  {t('Allow location')}
                </button>
                <button type="button" onClick={hide} className="rounded-full px-4 h-9 text-sm text-stone-600 hover:bg-stone-100">{t('Not now')}</button>
              </div>
            </>
          ) : (
            <>
              <p className="text-[15px] font-semibold text-stone-900">{t('Location is off for the Hub')}</p>
              <p className="mt-0.5 text-[13px] leading-5 text-stone-600">
                {t('The company expects location to be on while you use the Hub. To turn it on: tap the icon to the left of the address (lock or sliders), choose Location, then Allow, and reload the page.')}
              </p>
            </>
          )}
        </div>
        {phase === 'denied' && (
          <button type="button" aria-label={t('Hide')} onClick={hide} className="h-8 w-8 shrink-0 flex items-center justify-center rounded-full hover:bg-stone-100">
            <X size={16} className="text-stone-500" />
          </button>
        )}
      </div>
    </div>
  )
}
