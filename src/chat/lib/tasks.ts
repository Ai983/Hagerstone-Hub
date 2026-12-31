import { useEffect, useSyncExternalStore } from 'react'
import { getLang, t } from '../i18n'
import { api } from './api'
import type { MyTasks, Task, TaskCard, TaskStatus } from '../types'

/**
 * Hub tasks as the chat shows them: my own list ("My tasks") and the small card
 * on a message a task was made from.
 *
 * The task itself lives in the Hub's task system. The chat reads it through
 * chat.my_tasks / chat.task_cards and is told by a live `task` event when one
 * changes, so a card never shows an old status for long.
 */
export interface TaskState {
  /** null until the first answer from the server */
  mine: MyTasks | null
  /** by task id. null = the server says I may not see it (or it is gone). */
  cards: Record<string, TaskCard | null>
  /** bumped whenever any task changed, so open lists reload */
  version: number
}

const INITIAL: TaskState = { mine: null, cards: {}, version: 0 }
let state: TaskState = INITIAL
const listeners = new Set<() => void>()

function set(patch: Partial<TaskState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}
function subscribe(l: () => void) {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

/** Read a slice of the task state. The selector must return something already in the state. */
export function useTasks<T>(selector: (s: TaskState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state))
}

export const OPEN: TaskStatus[] = ['assigned', 'in_progress']
export const WAITING: TaskStatus[] = ['submitted', 'under_review']
export const isOpen = (x: { status: TaskStatus }) => OPEN.includes(x.status)
export const isWaiting = (x: { status: TaskStatus }) => WAITING.includes(x.status)
export const isDone = (x: { status: TaskStatus }) => x.status === 'completed' || x.status === 'verified'

let generation = 0
let loading: Promise<void> | null = null

/** Load my tasks again. Safe to call as often as needed. */
export function refreshTasks(): Promise<void> {
  if (loading) return loading
  const gen = generation
  loading = api.myTasks()
    .then((mine) => {
      if (gen !== generation) return
      // my own tasks are also the freshest copy of their cards
      const cards = { ...state.cards }
      for (const x of mine.tasks) if (x.id in cards) cards[x.id] = x
      set({ mine, cards })
    })
    .catch(() => { /* offline: the next reconnect asks again */ })
    .finally(() => { loading = null })
  return loading
}

// ── cards on messages: many messages ask at once, the server is asked once ──
const wanted = new Set<string>()
let timer: ReturnType<typeof setTimeout> | null = null

function want(id: string) {
  wanted.add(id)
  timer ??= setTimeout(() => void flushCards(), 60)
}

async function flushCards() {
  timer = null
  const gen = generation
  const ids = [...wanted].slice(0, 200)
  ids.forEach((id) => wanted.delete(id))
  if (wanted.size) timer = setTimeout(() => void flushCards(), 60)
  try {
    const rows = await api.taskCards(ids)
    if (gen !== generation) return
    const cards = { ...state.cards }
    for (const id of ids) cards[id] = null
    for (const r of rows) cards[r.id] = r
    set({ cards })
  } catch {
    /* the card keeps what the message itself says; it is asked again when the chat is next opened */
  }
}

/** The live card for a task on a message. undefined = not known yet, null = not for my eyes. */
export function useTaskCard(id: string): TaskCard | null | undefined {
  const card = useTasks((s) => s.cards[id])
  useEffect(() => {
    if (id && state.cards[id] === undefined) want(id)
  }, [id])
  return card
}

/** A task changed somewhere (live event). */
export function onTaskEvent(id: string): void {
  if (id && id in state.cards) want(id)
  set({ version: state.version + 1 })
  void refreshTasks()
}

/** Put a task I just changed into the list without waiting for the server's event. */
export function putTask(task: Task): void {
  const mine = state.mine
  const cards = task.id in state.cards ? { ...state.cards, [task.id]: task } : state.cards
  if (!mine) {
    set({ cards, version: state.version + 1 })
    return
  }
  const has = mine.tasks.some((x) => x.id === task.id)
  set({
    cards,
    version: state.version + 1,
    mine: { ...mine, tasks: has ? mine.tasks.map((x) => (x.id === task.id ? task : x)) : [...mine.tasks, task] },
  })
}

export function resetTasks(): void {
  generation++
  wanted.clear()
  if (timer) clearTimeout(timer)
  timer = null
  loading = null
  if (state !== INITIAL) {
    state = INITIAL
    listeners.forEach((l) => l())
  }
}

/** How many tasks wait for me: ones I must do, and finished ones I must check. */
export function tasksWaitingForMe(mine: MyTasks | null, me: string | null): number {
  if (!mine || !me) return 0
  return mine.tasks.filter((x) => (x.to === me && isOpen(x)) || (x.by === me && x.to !== me && isWaiting(x))).length
}

/** "16:30" → "4:30 pm" */
export function clockText(hhmm: string | null): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm ?? '')
  if (!m) return ''
  const h = Number(m[1])
  return `${h % 12 || 12}:${m[2]} ${h < 12 ? 'am' : 'pm'}`
}

/** "5 Jan" or "5 Jan, 4:30 pm" */
export function dueText(task: { due_date: string; due_time: string | null }, lang: string): string {
  const d = new Date(`${task.due_date}T00:00:00`)
  const day = Number.isNaN(d.getTime())
    ? task.due_date
    : d.toLocaleDateString(lang === 'hi' ? 'hi-IN' : 'en-IN', { day: 'numeric', month: 'short' })
  return task.due_time ? `${day}, ${clockText(task.due_time)}` : day
}

/** Today's date in India, as the server counts "late". */
export function todayIndia(): string {
  return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
}

/** The few words that say where a task stands, and their colour. */
export function taskPill(task: TaskCard, me: string): { text: string; tone: 'red' | 'amber' | 'grey' | 'blue' | 'green' } {
  if (task.status === 'cancelled') return { text: t('Cancelled'), tone: 'grey' }
  if (isDone(task)) return { text: t('Done'), tone: 'green' }
  if (isWaiting(task)) return { text: task.by === me && task.to !== me ? t('Check the proof') : t('Waiting for approval'), tone: 'blue' }
  if (task.late_days > 0) return { text: task.late_days === 1 ? t('1 day late') : t('{n} days late', { n: task.late_days }), tone: 'red' }
  if (task.due_date === todayIndia()) return { text: t('Due today'), tone: 'amber' }
  return { text: t('Due {when}', { when: dueText(task, getLang()) }), tone: 'grey' }
}

export const PILL: Record<string, string> = {
  red: 'bg-[#fde8e8] text-[#b42318]',
  amber: 'bg-[#fff3c4] text-[#7a5a00]',
  grey: 'bg-[#f0f2f5] text-[#54656f]',
  blue: 'bg-[#e1f0fb] text-[#0b5cab]',
  green: 'bg-[#d9fdd3] text-[#0a6b4f]',
}
