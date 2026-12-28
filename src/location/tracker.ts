import { useSyncExternalStore } from 'react'
import { supabase } from '../lib/supabase'

/**
 * Hub-wide location. While any Hub page is open ON SCREEN, the browser sends a
 * point when the Hub opens, each time it comes back to the screen, and then
 * every few minutes (the server says how often). Nothing is sent while the Hub
 * is in the background or closed: a web page cannot do that.
 *
 * The browser only reports what it measured. The edge function `location-ping`
 * decides who the person is, which site that is, and whether to store it.
 *
 * Asking: the person is asked ONCE on a device. The Hub shows its own short notice the
 * first time; after "Allow location" it never shows that notice again on this device and
 * simply reads the location. If the browser itself has to ask (first time, or because the
 * person chose "only this time"), that is the browser's own question and the only one.
 * If location is refused or blocked, the Hub cannot ask again (no web page can): it shows
 * a red bar with the steps to switch it on, and tries again by itself whenever the Hub
 * comes back to the screen.
 *
 * Accuracy: a phone's first answer is often rough (taken from Wi-Fi or the mobile tower).
 * Each reading therefore listens for up to 12 seconds and keeps the most exact point,
 * stopping early once it is good to 25 metres.
 *
 * Switched on at build time with VITE_HUB_LOCATION=true.
 */
export const LOCATION_ENABLED = import.meta.env.VITE_HUB_LOCATION === 'true'

export type LocationPhase =
  | 'idle' //        not started (signed out, or switched off)
  | 'unsupported' // this browser has no location
  | 'notice' //      the person has not yet been told / asked (once per device)
  | 'on' //          allowed and sending
  | 'denied' //      refused or blocked: the red bar with the steps is shown
  | 'off' //         switched off on the server

export interface LocationState {
  phase: LocationPhase
  /** last place the server matched, e.g. "Head Office" or "Outside" */
  site: string | null
  lastSentAt: number | null
  /** how exact the last point was, in metres */
  accuracy: number | null
}

const ACK_KEY = 'hs.loc.ack'
const GPS_OFF_KEY = 'hs.loc.off-sent'
const TICK_MS = 30_000
const GPS_OFF_EVERY_MS = 30 * 60_000
/** one reading listens this long at most, and stops early once it is this exact */
const SAMPLE_MS = 12_000
const GOOD_METRES = 25

let state: LocationState = { phase: 'idle', site: null, lastSentAt: null, accuracy: null }
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null
let permission: PermissionStatus | null = null
let intervalMs = 5 * 60_000
let busy = false
let running = false

function set(patch: Partial<LocationState>): void {
  state = { ...state, ...patch }
  for (const l of listeners) l()
}

export function useLocationState(): LocationState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )
}

const acknowledged = () => {
  try {
    return localStorage.getItem(ACK_KEY) !== null
  } catch {
    return false
  }
}
const remember = () => {
  try {
    localStorage.setItem(ACK_KEY, String(Date.now()))
  } catch {
    // private browsing: the notice is simply shown again next time
  }
}

/** The most exact point the device can give within a few seconds. Rejects with code 1 when location is refused. */
function fix(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    let best: GeolocationPosition | null = null
    let done = false
    let watch = 0
    const finish = (error?: GeolocationPositionError) => {
      if (done) return
      done = true
      navigator.geolocation.clearWatch(watch)
      clearTimeout(timer)
      if (error) reject(error)
      else if (best) resolve(best)
      else reject(new Error('no location in time'))
    }
    const timer = setTimeout(() => finish(), SAMPLE_MS)
    watch = navigator.geolocation.watchPosition(
      (pos) => {
        if (!best || pos.coords.accuracy < best.coords.accuracy) best = pos
        if (pos.coords.accuracy <= GOOD_METRES) finish()
      },
      (error) => {
        // refused: stop at once. Anything else (no signal yet): keep listening until the time is up.
        if (error.code === 1) finish(error)
      },
      { enableHighAccuracy: true, timeout: SAMPLE_MS, maximumAge: 0 },
    )
  })
}

async function send(body: Record<string, unknown>): Promise<void> {
  const { data, error } = await supabase.functions.invoke('location-ping', { body })
  if (error) throw error
  const res = data as { interval?: number; enabled?: boolean; site?: string } | null
  if (typeof res?.interval === 'number' && res.interval >= 60) intervalMs = res.interval * 1000
  if (res?.enabled === false) {
    set({ phase: 'off' })
    return
  }
  set({ lastSentAt: Date.now(), ...(typeof body.accuracy === 'number' ? { accuracy: body.accuracy } : {}), ...(res?.site ? { site: res.site } : {}) })
}

/** HR sees "location off" for this person, at most once per half hour. */
async function reportOff(): Promise<void> {
  const last = Number(localStorage.getItem(GPS_OFF_KEY) ?? 0)
  if (Date.now() - last < GPS_OFF_EVERY_MS) return
  localStorage.setItem(GPS_OFF_KEY, String(Date.now()))
  await send({ gps_off: true }).catch(() => {})
}

/** Reads the location once and sends it. True when a point was sent. A refusal flips to "denied". */
async function read(): Promise<boolean> {
  if (busy) return false
  busy = true
  try {
    const pos = await fix()
    if (!running) return false
    if (state.phase === 'denied') set({ phase: 'on' })
    await send({ latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy })
    return true
  } catch (e) {
    if ((e as GeolocationPositionError)?.code === 1 && running) {
      if (state.phase !== 'denied') set({ phase: 'denied' })
      void reportOff()
    }
    // no fix in time, or no network: the next tick tries again
    return false
  } finally {
    busy = false
  }
}

async function tick(force = false): Promise<void> {
  if (!running || busy || document.visibilityState !== 'visible') return
  if (state.phase !== 'on') return
  if (!force && state.lastSentAt && Date.now() - state.lastSentAt < intervalMs) return
  await read()
}

function onVisible(): void {
  if (document.visibilityState !== 'visible') return
  // Switched off, then perhaps switched on in the phone's settings meanwhile: look again, quietly.
  if (state.phase === 'denied') {
    if (permission?.state !== 'denied') void read()
    return
  }
  // Coming back to the screen counts as a fresh look, but not more than once a minute.
  if (!state.lastSentAt || Date.now() - state.lastSentAt > 60_000) void tick(true)
}

function applyPermission(p: PermissionState | 'unknown'): void {
  if (p === 'denied') {
    set({ phase: 'denied' })
    void reportOff()
  } else if (p === 'granted' || acknowledged()) {
    // Already allowed, or the person said yes on this device before: no notice, just read it.
    // (If the browser still has to ask, it asks by itself, once.)
    if (p === 'granted') remember()
    set({ phase: 'on' })
    void tick(true)
  } else {
    set({ phase: 'notice' })
  }
}

/** Start for the signed-in person. Safe to call again. */
export async function startLocation(): Promise<void> {
  if (!LOCATION_ENABLED || running) return
  running = true
  if (!('geolocation' in navigator)) {
    set({ phase: 'unsupported' })
    return
  }
  document.addEventListener('visibilitychange', onVisible)
  timer = setInterval(() => void tick(), TICK_MS)
  try {
    permission = await navigator.permissions.query({ name: 'geolocation' })
    if (!running) return
    permission.onchange = () => {
      if (permission) applyPermission(permission.state)
    }
    applyPermission(permission.state)
  } catch {
    applyPermission('unknown')
  }
}

export function stopLocation(): void {
  running = false
  if (timer) clearInterval(timer)
  timer = null
  if (permission) permission.onchange = null
  permission = null
  document.removeEventListener('visibilitychange', onVisible)
  if (state.phase !== 'idle') set({ phase: 'idle', site: null, lastSentAt: null, accuracy: null })
}

/**
 * The "Allow location" button on the notice. Records that the person was told,
 * then asks the browser (which shows its own prompt the first time).
 */
export async function allowLocation(): Promise<void> {
  remember()
  set({ phase: 'on' })
  await tick(true)
}

/**
 * The "Try again" button in the "location is off" steps. True when location works now.
 * (A browser that has blocked location answers "no" at once; the steps tell the person where to allow it.)
 */
export async function retryLocation(): Promise<boolean> {
  if (!running || !('geolocation' in navigator)) return false
  return read()
}
