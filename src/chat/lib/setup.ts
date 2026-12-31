import { useEffect, useSyncExternalStore } from 'react'
import { api } from './api'
import { getDevice, phoneBrand, syncPush, useDevice } from './push'

/**
 * Getting phones ready before chat opens ("setup", see chat_18_setup.sql):
 * what the phone needs to register for notifications, and a short report of how
 * far each device is, so the superadmin can see who still needs help.
 */
export interface SetupInfo {
  me: string | null
  vapid: string | null
  failed: boolean
}

const NONE: SetupInfo = { me: null, vapid: null, failed: false }
let info: SetupInfo = NONE
let run = 0
const listeners = new Set<() => void>()
const set = (next: SetupInfo) => {
  info = next
  listeners.forEach((l) => l())
}

export function useSetupInfo(): SetupInfo {
  return useSyncExternalStore((l) => {
    listeners.add(l)
    return () => { listeners.delete(l) }
  }, () => info)
}

/** Ask the server for the details; tries again by itself on a weak network. */
export async function startSetup(): Promise<void> {
  const mine = ++run
  for (let i = 0; ; i++) {
    try {
      const r = await api.setupInfo()
      if (mine !== run) return
      set({ me: r.employee_id, vapid: r.vapid_public_key, failed: false })
      await syncPush(r.employee_id, r.vapid_public_key)
      return
    } catch {
      if (mine !== run) return
      if (i >= 2) set({ ...info, failed: true })
      await new Promise((r) => setTimeout(r, Math.min(3_000 * 2 ** i, 60_000)))
      if (mine !== run) return
    }
  }
}

export function stopSetup(): void {
  run++
  set(NONE)
}

const DEVICE_KEY = 'hs.setup.device'
const SENT_KEY = 'hs.setup.sent'

function deviceName(): string {
  let id = localStorage.getItem(DEVICE_KEY)
  if (!id) {
    id = crypto.randomUUID()
    localStorage.setItem(DEVICE_KEY, id)
  }
  return id
}

/** Tell the server how far this device is. Never throws; says nothing when nothing changed today. */
export async function reportDevice(me: string, extra: { test?: 'yes' | 'no'; problem?: string } = {}): Promise<void> {
  try {
    const d = getDevice()
    const r = {
      device: deviceName(), platform: d.platform, brand: d.platform === 'android' ? await phoneBrand() : null,
      installed: d.installed || d.justInstalled, permission: d.permission, subscribed: d.subscribed,
      test: extra.test ?? null, problem: extra.problem ?? null,
    }
    const mark = `${me}|${new Date().toDateString()}|${JSON.stringify(r)}`
    if (localStorage.getItem(SENT_KEY) === mark) return
    await api.setupReport(r)
    localStorage.setItem(SENT_KEY, mark)
  } catch {
    // no network, or storage is closed: the next change reports again
  }
}

/** Keeps the report current while the Hub is open. */
export function useDeviceReport(me: string | null | undefined): void {
  const d = useDevice()
  useEffect(() => {
    if (!me) return
    // the first moments after loading are not the final state yet (the registration is being checked)
    const timer = setTimeout(() => void reportDevice(me), 4_000)
    return () => clearTimeout(timer)
  }, [me, d])
}

/** Is there anything left to do on this device? */
export const deviceReady = (d: ReturnType<typeof useDevice>) =>
  d.permission === 'granted' && d.subscribed && (d.installed || d.justInstalled || d.platform === 'desktop')
