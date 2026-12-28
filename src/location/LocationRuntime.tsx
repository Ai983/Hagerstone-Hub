import { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { MapPin } from 'lucide-react'
import { useAuth } from '../hooks/useAuth'
import { LOCATION_ENABLED, allowLocation, startLocation, stopLocation, useLocationState } from './tracker'
import { HIDE_KEY, LocationOffBar } from './LocationHelp'
import { useAccess } from '../chat/access'
import { t } from '../chat/i18n'

/**
 * Mounted once for the whole Hub (see App.tsx), so location is shared on every
 * Hub page and not only on one screen.
 *
 * The person is asked once on a device: a short notice (what is shared) with one
 * "Allow location" button. After that the Hub never shows the notice again there.
 * If location is refused or blocked, a red "Location is off" bar stays until it is
 * switched on again; it opens the steps for that phone. (In the chat page the bar is
 * part of the page, see ChatPage; everywhere else it floats under the top bar.)
 *
 * Does nothing at all unless VITE_HUB_LOCATION is "true", and stays off the sign-in page.
 * The server also decides per person (see chat/access.ts): for a person it says "no" to,
 * no notice is shown and no location is read or sent.
 */
export function LocationRuntime() {
  const { pathname } = useLocation()
  if (!LOCATION_ENABLED || pathname === '/login') return null
  return <Runtime inChat={pathname === '/chat' || pathname.startsWith('/chat/')} />
}

function Runtime({ inChat }: { inChat: boolean }) {
  const { status } = useAuth()
  const access = useAccess()
  const { phase } = useLocationState()
  const [hidden] = useState(() => sessionStorage.getItem(HIDE_KEY) === '1')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (status === 'ready' && access.location) void startLocation()
    else if (status === 'anon' || status === 'no-profile' || !access.location) stopLocation()
  }, [status, access.location])
  useEffect(() => () => stopLocation(), [])

  if (hidden) return null
  if (phase === 'denied') return inChat ? null : <LocationOffBar floating />
  if (phase !== 'notice') return null

  return (
    <div className="fixed inset-x-0 top-0 z-[60] flex justify-center p-3 pointer-events-none" role="region" aria-label={t('Location')}>
      <div className="pointer-events-auto w-full max-w-md rounded-2xl bg-white shadow-xl border border-stone-200 p-4 flex gap-3" data-testid="location-notice">
        <div className="h-10 w-10 shrink-0 rounded-full flex items-center justify-center bg-emerald-50 text-emerald-700">
          <MapPin size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold text-stone-900">{t('Location while the Hub is open')}</p>
          <p className="mt-0.5 text-[13px] leading-5 text-stone-600">
            {t('The Hub shares your location with the company while it is open on your screen. It stops when you close the Hub or switch to another app. You are asked only once.')}
          </p>
          <div className="mt-3">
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
          </div>
        </div>
      </div>
    </div>
  )
}
