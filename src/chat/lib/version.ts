import { toast } from 'sonner'
import { t } from '../i18n'

declare const __HUB_BUILD_ID__: string

const CHECK_EVERY_MS = 10 * 60_000
let lastCheck = 0
let told = false

/**
 * Has a newer build of the Hub been released since this tab was opened?
 * The build writes its id to /version.json; if it differs from the id baked
 * into the running app, offer a refresh once. On localhost there is no
 * version.json, so nothing happens.
 */
async function check(): Promise<void> {
  if (told || document.visibilityState !== 'visible' || Date.now() - lastCheck < CHECK_EVERY_MS) return
  lastCheck = Date.now()
  try {
    const res = await fetch('/version.json', { cache: 'no-store' })
    if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return
    const live = (await res.json()) as { id?: string }
    if (!live.id || live.id === __HUB_BUILD_ID__) return
    told = true
    toast(t('A new version of the Hub is ready'), {
      description: t('Refresh to get the latest fixes.'),
      duration: Infinity,
      action: { label: t('Refresh'), onClick: () => window.location.reload() },
    })
  } catch {
    // offline: try again later
  }
}

let started = false
export function watchForNewVersion(): void {
  if (started) return
  started = true
  lastCheck = Date.now() // a tab that just loaded is up to date
  document.addEventListener('visibilitychange', () => void check())
  setInterval(() => void check(), CHECK_EVERY_MS)
}
