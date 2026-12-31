import { useSyncExternalStore } from 'react'
import { api } from './api'

/**
 * Install-as-app and notifications for this device.
 *
 * - The service worker (/sw.js) only shows notifications; it caches nothing.
 * - The browser's "push address" is stored on the server per person. Signing
 *   out removes it, and another person signing in on the same browser takes it
 *   over, so a device never shows someone else's messages.
 * - iPhone and iPad allow notifications only for the app added to the Home
 *   Screen, never for a Safari tab.
 */

export type Platform = 'ios' | 'android' | 'desktop'

export interface DeviceState {
  platform: Platform
  /** running as the installed app (opened from the home screen) */
  installed: boolean
  /** installed from this browser, but this is still the browser tab: open the app from the home screen */
  justInstalled: boolean
  /** the browser offered an install prompt we can show (Android, desktop Chrome/Edge) */
  canInstall: boolean
  /** this browser can receive notifications at all */
  supported: boolean
  /** iPhone/iPad in a Safari tab: must be added to the Home Screen first */
  needsInstall: boolean
  permission: 'default' | 'granted' | 'denied' | 'unsupported'
  /** this device is registered on the server for the signed-in person */
  subscribed: boolean
}

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const SYNC_KEY = 'hs.chat.push'
const INSTALLED_KEY = 'hs.chat.installed'

function platform(): Platform {
  const ua = navigator.userAgent
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios'
  if (/Android/.test(ua)) return 'android'
  return 'desktop'
}

function isInstalled(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  )
}

function installedHere(): boolean {
  try {
    return localStorage.getItem(INSTALLED_KEY) === '1'
  } catch {
    return false
  }
}
function rememberInstalled(yes: boolean): void {
  try {
    if (yes) localStorage.setItem(INSTALLED_KEY, '1')
    else localStorage.removeItem(INSTALLED_KEY)
  } catch { /* private mode */ }
}

function pushSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

let installEvent: InstallPromptEvent | null = null
let subscribed = false
let snapshot: DeviceState = read()
const listeners = new Set<() => void>()

function read(): DeviceState {
  const p = platform()
  const supported = pushSupported()
  const installed = isInstalled()
  return {
    platform: p,
    installed,
    justInstalled: !installed && !installEvent && installedHere(),
    canInstall: !!installEvent && !installed,
    supported,
    needsInstall: p === 'ios' && !installed,
    permission: supported ? Notification.permission : 'unsupported',
    subscribed,
  }
}

function refresh(): void {
  const next = read()
  if ((Object.keys(next) as (keyof DeviceState)[]).every((k) => next[k] === snapshot[k])) return
  snapshot = next
  for (const l of listeners) l()
}

export function useDevice(): DeviceState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => snapshot,
  )
}

export function getDevice(): DeviceState {
  return snapshot
}

function head(tag: 'link' | 'meta', attrs: Record<string, string>): void {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  document.head.appendChild(el)
}

let started = false

/**
 * Called once when the Hub loads with chat switched on. Added from code (not
 * written into index.html) so that, while chat is switched off, the Hub page is
 * byte-for-byte what it was.
 */
export function initDevice(): void {
  if (started) return
  started = true
  // use-credentials: a test link protected by a Vercel login serves this file only with the
  // login cookie; without it the phone cannot offer "Install app" there. No effect on the live Hub.
  head('link', { rel: 'manifest', href: '/manifest.webmanifest', crossorigin: 'use-credentials' })
  head('link', { rel: 'apple-touch-icon', href: '/icons/apple-touch-icon.png' })
  head('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' })
  head('meta', { name: 'mobile-web-app-capable', content: 'yes' })
  head('meta', { name: 'apple-mobile-web-app-title', content: 'Hagerstone' })
  head('meta', { name: 'theme-color', content: '#ffffff' })

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault() // we show our own "Install app" button
    installEvent = e as InstallPromptEvent
    rememberInstalled(false) // the browser only offers this while the app is not on the phone
    refresh()
  })
  window.addEventListener('appinstalled', () => {
    installEvent = null
    rememberInstalled(true)
    refresh()
  })
  window.matchMedia('(display-mode: standalone)').addEventListener('change', refresh)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh() // permission may have been changed in settings
  })

  if ('serviceWorker' in navigator) {
    const register = () => void navigator.serviceWorker.register('/sw.js').catch(() => {})
    if (document.readyState === 'complete') register()
    else window.addEventListener('load', register, { once: true })
  }
}

/** Shows the browser's install prompt. false = not available or the person said no. */
export async function promptInstall(): Promise<boolean> {
  const e = installEvent
  if (!e) return false
  await e.prompt()
  const choice = await e.userChoice.catch(() => ({ outcome: 'dismissed' as const }))
  installEvent = null
  refresh()
  return choice.outcome === 'accepted'
}

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64url.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false
  const x = new Uint8Array(a)
  return x.length === b.length && x.every((v, i) => v === b[i])
}

function toB64url(buf: ArrayBuffer | null): string {
  if (!buf) return ''
  let bin = ''
  for (const b of new Uint8Array(buf)) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function registration(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register('/sw.js')
  return navigator.serviceWorker.ready
}

/**
 * Makes sure this browser has a push address made with our key and that the
 * server knows it belongs to `employeeId`. Safe to call on every start: the
 * server is only called when something changed or once a day.
 */
async function subscribe(employeeId: string, vapidKey: string, force: boolean): Promise<void> {
  const reg = await registration()
  const wanted = keyBytes(vapidKey)
  let sub = await reg.pushManager.getSubscription()
  if (sub && !sameKey(sub.options.applicationServerKey, wanted)) {
    await sub.unsubscribe() // made with an older key: useless now
    sub = null
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted })

  const mark = `${employeeId}|${sub.endpoint}`
  let saved: { mark?: string; at?: number }
  try {
    saved = JSON.parse(localStorage.getItem(SYNC_KEY) ?? '{}')
  } catch {
    saved = {}
  }
  if (force || saved.mark !== mark || Date.now() - (saved.at ?? 0) > 24 * 3600_000) {
    await api.registerPush(sub.endpoint, toB64url(sub.getKey('p256dh')), toB64url(sub.getKey('auth')), navigator.userAgent)
    localStorage.setItem(SYNC_KEY, JSON.stringify({ mark, at: Date.now() }))
  }
  subscribed = true
  refresh()
}

// ── a phone that is allowed but could not register keeps trying by itself ──
// Seen on 28 Dec 2026: an Android phone on the office Wi-Fi got "push service error" from the
// phone's own notification service 14 times in a row, and registered at once on mobile data.
// So: try again whenever the network changes, when the app comes back to the screen, and
// every two minutes while the app is open. It asks the person nothing.
const RETRY_MS = 2 * 60_000
const RETRY_MAX = 60
let pending: { employeeId: string; vapidKey: string } | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let retries = 0
let retrying = false
let retryHooked = false

async function retryNow(): Promise<void> {
  if (!pending || retrying || subscribed) return
  if (!pushSupported() || Notification.permission !== 'granted' || !navigator.onLine) return
  retrying = true
  const { employeeId, vapidKey } = pending
  try {
    await subscribe(employeeId, vapidKey, true)
    void api.reportError('push_enable_recovered', `after ${retries} more tries`)
    stopRetry()
  } catch {
    retries += 1
    if (retries >= RETRY_MAX) stopRetry()
  } finally {
    retrying = false
  }
}

function stopRetry(): void {
  pending = null
  retries = 0
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
}

function keepTrying(employeeId: string, vapidKey: string): void {
  pending = { employeeId, vapidKey }
  if (!retryHooked) {
    retryHooked = true
    const soon = () => { setTimeout(() => void retryNow(), 3000) } // let the new network settle
    window.addEventListener('online', soon)
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') soon() })
    ;(navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener('change', soon)
  }
  const tick = () => {
    retryTimer = setTimeout(() => { void retryNow().finally(() => { if (pending) tick() }) }, RETRY_MS)
  }
  if (!retryTimer) tick()
}

/** On every chat start: keep an already-allowed device registered. Asks nothing. */
export async function syncPush(employeeId: string, vapidKey: string | null | undefined): Promise<void> {
  refresh()
  if (!vapidKey || !pushSupported() || Notification.permission !== 'granted') return
  try {
    await subscribe(employeeId, vapidKey, false)
  } catch {
    keepTrying(employeeId, vapidKey) // offline or the push service is unreachable
  }
}

/** 'failed' = the phone's notification service refused; 'failed-brave' = the same, in the Brave browser (which blocks it until allowed). */
export type EnableResult = 'on' | 'blocked' | 'dismissed' | 'unsupported' | 'failed' | 'failed-brave'

/** Brave looks exactly like Chrome in its name; this is the one way to tell. */
async function isBrave(): Promise<boolean> {
  try {
    return (await (navigator as Navigator & { brave?: { isBrave: () => Promise<boolean> } }).brave?.isBrave()) === true
  } catch {
    return false
  }
}

/** The "Turn on notifications" button. Must be called from a tap (browsers require it). */
export async function enablePush(employeeId: string, vapidKey: string | null | undefined): Promise<EnableResult> {
  if (!pushSupported() || !vapidKey) return 'unsupported'
  let permission = Notification.permission
  if (permission === 'default') permission = await Notification.requestPermission()
  refresh()
  if (permission === 'denied') return 'blocked'
  if (permission !== 'granted') return 'dismissed'
  try {
    await subscribe(employeeId, vapidKey, true)
    stopRetry()
    return 'on'
  } catch (e) {
    keepTrying(employeeId, vapidKey)
    // shows up in the superadmin Health tab, so a phone that cannot register is noticed
    const [brave, brand] = await Promise.all([isBrave(), phoneBrand()])
    const what = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
    void api.reportError('push_enable_failed', `${brave ? 'brave' : 'not-brave'} ${brand ?? platform()} ${isInstalled() ? 'app' : 'tab'} net=${(navigator as Navigator & { connection?: { type?: string } }).connection?.type ?? '?'} online=${navigator.onLine}: ${what}`)
    return brave ? 'failed-brave' : 'failed'
  }
}

/**
 * Before signing out (the login is still valid here): take this device off the
 * person's notification list, so it stops showing their messages.
 */
export async function forgetPush(): Promise<void> {
  stopRetry()
  subscribed = false
  localStorage.removeItem(SYNC_KEY)
  refresh()
  if (!pushSupported()) return
  try {
    const reg = await navigator.serviceWorker.getRegistration()
    const sub = await reg?.pushManager.getSubscription()
    for (const n of (await reg?.getNotifications()) ?? []) n.close()
    if (!sub) return
    // Two independent locks on the same door, started together:
    //  - dropping the browser's own subscription needs no login and makes the
    //    address dead at the push service, so nothing can be shown here again;
    //  - telling our server removes the row straight away. If that call is too
    //    slow to finish before the login ends, the server still removes the row
    //    the first time the push service answers "gone".
    await Promise.allSettled([sub.unsubscribe(), api.unregisterPush(sub.endpoint)])
  } catch {
    // nothing more to do
  }
}

/** Opening a chat removes its notification from the phone's notification list. */
export async function clearNotifications(conversationId: string): Promise<void> {
  if (!('serviceWorker' in navigator)) return
  try {
    const reg = await navigator.serviceWorker.getRegistration()
    for (const n of (await reg?.getNotifications({ tag: conversationId })) ?? []) n.close()
  } catch {
    // ignore
  }
}

/** Unread number on the app icon (installed app; ignored where unsupported). */
export function setBadge(count: number): void {
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
  try {
    if (count > 0) void nav.setAppBadge?.(count)?.catch(() => {})
    else void nav.clearAppBadge?.()?.catch(() => {})
  } catch {
    // ignore
  }
}

export type PhoneBrand = 'xiaomi' | 'oppo' | 'vivo' | 'realme' | 'oneplus' | 'samsung' | null

/**
 * Best guess of the phone maker, to show the right battery-saver steps. Chrome
 * hides the model in the normal user-agent text, so ask for it the new way.
 */
export async function phoneBrand(): Promise<PhoneBrand> {
  let model: string
  try {
    const data = (navigator as Navigator & {
      userAgentData?: { getHighEntropyValues: (h: string[]) => Promise<{ model?: string }> }
    }).userAgentData
    model = (await data?.getHighEntropyValues(['model']))?.model ?? ''
  } catch {
    model = ''
  }
  const text = `${model} ${navigator.userAgent}`
  if (/\b(Redmi|POCO|Xiaomi|Mi \d|M2\d{3}|2\d{3}[0-9A-Z]{4,})/i.test(text)) return 'xiaomi'
  if (/\bRMX\d|realme/i.test(text)) return 'realme'
  if (/\bCPH\d|OPPO/i.test(text)) return 'oppo'
  if (/\bV\d{4}|vivo|iQOO/i.test(text)) return 'vivo'
  if (/OnePlus|\b(NE|LE|KB|IN|CPH2[4-9])\d{4}\b/i.test(text)) return 'oneplus'
  if (/\bSM-|Samsung/i.test(text)) return 'samsung'
  return null
}

// ── the "set up this device" reminder in the chat list ──

const DISMISS_KEY = 'hs.chat.setup.later'
const ASK_AGAIN_MS = 3 * 24 * 3600_000

/** true = this device still has something worth setting up (used for the banner in the chat list). */
export function needsSetup(d: DeviceState, hasKey: boolean): boolean {
  if (!hasKey) return false
  if (d.needsInstall) return true // iPhone in a Safari tab: no notifications until installed
  if (!d.supported) return false // nothing the person can do here
  return d.permission === 'default' || (d.permission === 'granted' && !d.subscribed)
}

export function setupDismissed(): boolean {
  const at = Number(localStorage.getItem(DISMISS_KEY) ?? 0)
  return Date.now() - at < ASK_AGAIN_MS
}

export function dismissSetup(): void {
  localStorage.setItem(DISMISS_KEY, String(Date.now()))
}
