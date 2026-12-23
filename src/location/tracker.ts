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
 * Switched on at build time with VITE_HUB_LOCATION=true.
 */
export const LOCATION_ENABLED = import.meta.env.VITE_HUB_LOCATION === 'true'

export type LocationPhase =
  | 'idle' //        not started (signed out, or switched off)
  | 'unsupported' // this browser has no location
  | 'notice' //      the person has not yet been told / asked
  | 'on' //          allowed and sending
  | 'denied' //      blocked in the browser
  | 'off' //         switched off on the server

export interface LocationState {
  phase: LocationPhase
  /** last place the server matched, e.g. "Head Office" or "Outside" */
  site: string | null
  lastSentAt: number | null
}

const ACK_KEY = 'hs.loc.ack'
const GPS_OFF_KEY = 'hs.loc.off-sent'
const TICK_MS = 30_000
const GPS_OFF_EVERY_MS = 30 * 60_000

let state: LocationState = { phase: 'idle', site: null, lastSentAt: null }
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

const acknowledged = () => localStorage.getItem(ACK_KEY) !== null

function fix(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: 20_000,
      maximumAge: 60_000,
    })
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
  set({ lastSentAt: Date.now(), ...(res?.site ? { site: res.site } : {}) })
}

/** HR sees "location off" for this person, at most once per half hour. */
async function reportOff(): Promise<void> {
  const last = Number(localStorage.getItem(GPS_OFF_KEY) ?? 0)
  if (Date.now() - last < GPS_OFF_EVERY_MS) return
  localStorage.setItem(GPS_OFF_KEY, String(Date.now()))
  await send({ gps_off: true }).catch(() => {})
}

async function tick(force = false): Promise<void> {
  if (!running || busy || document.visibilityState !== 'visible') return
  if (state.phase !== 'on') return
  if (!force && state.lastSentAt && Date.now() - state.lastSentAt < intervalMs) return
  busy = true
  try {
    const pos = await fix()
    await send({ latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy })
  } catch (e) {
    if ((e as GeolocationPositionError)?.code === 1) {
      set({ phase: 'denied' })
      void reportOff()
    }
    // no fix in time, or no network: the next tick tries again
  } finally {
    busy = false
  }
}

function onVisible(): void {
  if (document.visibilityState !== 'visible') return
  // Coming back to the screen counts as a fresh look, but not more than once a minute.
  if (!state.lastSentAt || Date.now() - state.lastSentAt > 60_000) void tick(true)
}

function applyPermission(p: PermissionState | 'unknown'): void {
  if (p === 'denied') {
    set({ phase: 'denied' })
    void reportOff()
  } else if (p === 'granted' && acknowledged()) {
    set({ phase: 'on' })
    void tick(true)
  } else if (acknowledged() && p === 'unknown') {
    set({ phase: 'on' }) // old browser: just try; a refusal flips to "denied"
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
  if (state.phase !== 'idle') set({ phase: 'idle', site: null, lastSentAt: null })
}

/**
 * The "Allow location" button on the notice. Records that the person was told,
 * then asks the browser (which shows its own prompt the first time).
 */
export async function allowLocation(): Promise<void> {
  localStorage.setItem(ACK_KEY, String(Date.now()))
  set({ phase: 'on' })
  await tick(true)
}
