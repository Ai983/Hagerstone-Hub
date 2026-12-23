import { useSyncExternalStore } from 'react'

/**
 * The words on the chat's buttons, menus and notes in English or Hindi.
 * Messages people write are never translated.
 *
 * The English sentence itself is the key: t('Reply') gives 'Reply' or its Hindi.
 * A sentence with no Hindi yet simply stays English, so nothing can show up blank.
 * Parts in {curly} brackets are filled in: t('{n} members', { n: 4 }).
 *
 * The Hindi dictionary is downloaded only by people who choose Hindi; until it has
 * arrived (a moment, once) the screen stays in English.
 */
export type Lang = 'en' | 'hi'

const KEY = 'hs.chat.lang'
const listeners = new Set<() => void>()

function read(): Lang {
  try {
    return localStorage.getItem(KEY) === 'hi' ? 'hi' : 'en'
  } catch {
    return 'en'
  }
}

let chosen: Lang = read()
let dict: Record<string, string> | null = null
let loading: Promise<void> | null = null

/** Fetches the Hindi dictionary (once). Safe to call again; a failed download is retried next time. */
export function loadHindi(): Promise<void> {
  loading ??= import('./hi')
    .then((m) => {
      dict = m.hi
      listeners.forEach((l) => l())
    })
    .catch(() => {
      loading = null // offline: stay in English for now
    })
  return loading
}
if (chosen === 'hi') void loadHindi()

/** The language on screen right now. */
export function getLang(): Lang {
  return chosen === 'hi' && dict ? 'hi' : 'en'
}

export function setLang(next: Lang): void {
  if (next === chosen) return
  chosen = next
  try {
    localStorage.setItem(KEY, next)
  } catch {
    // private mode: the choice lasts until the page is closed
  }
  if (next === 'hi' && !dict) void loadHindi()
  else listeners.forEach((l) => l())
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/** The chosen language; the screen that reads it is redrawn when it changes. */
export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, getLang)
}

export function translate(text: string, to: Lang, vars?: Record<string, string | number>): string {
  const s = to === 'hi' ? (dict?.[text] ?? text) : text
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s
}

export function t(text: string, vars?: Record<string, string | number>): string {
  return translate(text, getLang(), vars)
}
