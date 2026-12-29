// Unsaved DPR settings, kept outside the page so that switching tabs, opening a
// report, pressing Back or leaving Employee Management cannot drop them. They
// stay until saved or discarded. Memory only: reloading or closing the browser
// tab would lose them, so the browser is asked to warn first.
import { useCallback, useSyncExternalStore } from 'react'
import type { DprSettingRow } from './dpr'

export type DprDraft = Pick<DprSettingRow, 'dpr_enabled' | 'dpr_type' | 'is_incharge' | 'site_ids'> & {
  /** Differs from what is saved (an edit that was undone by hand does not). */
  changed: boolean
}
export type DprDrafts = Record<string, DprDraft>

const NONE: DprDrafts = {}
// Kept with the admin who made them: another login never sees or saves them.
let store: { owner: string; drafts: DprDrafts } = { owner: '', drafts: NONE }
const listeners = new Set<() => void>()
const warn = (e: BeforeUnloadEvent) => e.preventDefault()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export const hasUnsaved = (drafts: DprDrafts) => Object.values(drafts).some((d) => d.changed)

export function useDprDrafts(owner: string) {
  const snapshot = useSyncExternalStore(subscribe, () => store)
  const drafts = snapshot.owner === owner ? snapshot.drafts : NONE
  const setDrafts = useCallback((update: (d: DprDrafts) => DprDrafts) => {
    store = { owner, drafts: update(store.owner === owner ? store.drafts : NONE) }
    if (hasUnsaved(store.drafts)) window.addEventListener('beforeunload', warn)
    else window.removeEventListener('beforeunload', warn)
    listeners.forEach((l) => l())
  }, [owner])
  return [drafts, setDrafts] as const
}
