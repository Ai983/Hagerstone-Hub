import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { t } from '../i18n'
import { api } from '../lib/api'
import { personName } from '../lib/format'
import { useChat } from '../lib/store'
import { refreshTasks } from '../lib/tasks'
import type { AdminReminders, AdminTasks } from '../types'
import { Spinner } from './bits'

const TIME = /^([01]?\d|2[0-3]):[0-5]\d$/
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']
const field = 'rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-2.5 h-9 text-sm bg-white'

/**
 * Superadmin: the two automatic helpers.
 *  - Attendance reminders: a chat message to people who have not punched in or out.
 *  - Task follow-ups: new-task notice, due and late reminders, approval reminders.
 * Both are off until switched on here, and both only reach people who can open chat.
 */
export function FollowupsTab() {
  const people = useChat((s) => s.people)
  const [rem, setRem] = useState<AdminReminders | null>(null)
  const [tasks, setTasks] = useState<AdminTasks | null>(null)
  const [busy, setBusy] = useState(false)
  // the reminder form
  const [punchIn, setPunchIn] = useState('')
  const [hrList, setHrList] = useState('')
  const [punchOut, setPunchOut] = useState('')
  const [noLocation, setNoLocation] = useState(true)
  const [hrPeople, setHrPeople] = useState<string[]>([])
  // the task form
  const [morning, setMorning] = useState('')
  const [evening, setEvening] = useState('')
  const [weekly, setWeekly] = useState('')
  const [weeklyDay, setWeeklyDay] = useState(1)
  const [from, setFrom] = useState('')
  const [showMissing, setShowMissing] = useState(false)

  const apply = useCallback((r: AdminReminders, k: AdminTasks) => {
    setRem(r)
    setTasks(k)
    setPunchIn((r.config.punch_in ?? []).join(', '))
    setHrList(r.config.hr_list ?? '')
    setPunchOut(r.config.punch_out ?? '')
    setNoLocation(r.config.no_location !== false)
    setHrPeople(r.config.hr_people ?? [])
    setMorning(k.times.morning ?? '')
    setEvening(k.times.evening ?? '')
    setWeekly(k.times.weekly ?? '')
    setWeeklyDay(k.times.weekly_day ?? 1)
    setFrom(k.from ?? '')
  }, [])
  useEffect(() => {
    let alive = true
    Promise.all([api.adminReminders(), api.adminTasks()])
      .then(([r, k]) => { if (alive) apply(r, k) })
      .catch((e: Error) => toast.error(t(e.message)))
    return () => {
      alive = false
    }
  }, [apply])

  const run = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try {
      await work()
      toast.success(done)
      const [r, k] = await Promise.all([api.adminReminders(), api.adminTasks()])
      apply(r, k)
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  if (!rem || !tasks) return <div className="flex justify-center py-10"><Spinner /></div>

  const saveReminders = () => {
    const times = punchIn.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean)
    if (times.some((x) => !TIME.test(x)) || (hrList && !TIME.test(hrList)) || (punchOut && !TIME.test(punchOut))) {
      toast.error(t('Write each time like 10:00 or 19:30'))
      return
    }
    void run(() => api.setSetting('reminders', {
      ...rem.config, punch_in: times, hr_list: hrList || null, punch_out: punchOut || null, no_location: noLocation, hr_people: hrPeople,
    }), t('Saved'))
  }
  const saveTasks = () => {
    if ([morning, evening, weekly].some((x) => x && !TIME.test(x))) {
      toast.error(t('Write each time like 10:00 or 19:30'))
      return
    }
    void run(async () => {
      await api.setSetting('task_times', { ...tasks.times, morning: morning || null, evening: evening || null, weekly: weekly || null, weekly_day: weeklyDay })
      if (from && from !== tasks.from) await api.setSetting('tasks_from', from)
      void refreshTasks()
    }, t('Saved'))
  }

  const today = rem.today
  const sent = (kinds: string[], from_: Record<string, number>) => kinds.reduce((n, k) => n + (from_[k] ?? 0), 0)
  const staff = Object.values(people).filter((p) => p.active).sort((a, b) => a.name.localeCompare(b.name))
  const stat = (label: string, value: number | string) => (
    <div key={label} className="rounded-xl bg-[#f0f2f5] p-2.5 min-w-0">
      <div className="text-xl font-semibold text-[#111b21] tabular-nums truncate">{value}</div>
      <div className="text-xs text-[#667781] break-words">{t(label)}</div>
    </div>
  )

  return (
    <div className="p-4 sm:p-5 space-y-8" data-testid="followups-tab">
      {/* ── attendance reminders ── */}
      <section className="space-y-3">
        <label className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 accent-[#00a884]"
            checked={rem.enabled}
            disabled={busy}
            onChange={() => {
              if (rem.enabled || window.confirm(t('Switch attendance reminders on? People who can open chat and have not punched in will get a chat message at the times below.'))) {
                void run(() => api.setSetting('reminders_enabled', !rem.enabled), rem.enabled ? t('Attendance reminders are off') : t('Attendance reminders are on'))
              }
            }}
          />
          <span>
            <span className="block text-sm font-medium text-[#111b21]">{t('Attendance reminders')}</span>
            <span className="block text-xs text-[#667781]">{t('A chat message to a person who must mark attendance, has no leave for today, and has not punched in. Not sent on holidays or on the weekly off. HR gets one list of who is still missing.')}</span>
          </span>
        </label>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {stat('Must punch in today', today.day_off ? '–' : today.expected)}
          {stat('Punched in', today.punched_in)}
          {stat('On leave', today.on_leave)}
          {stat('Reminders sent today', sent(['punch_in', 'punch_out', 'hr_list', 'no_location'], rem.sent_today))}
        </div>
        {today.missing.length > 0 && (
          <div className="rounded-lg border border-[#e9edef]">
            <button type="button" aria-expanded={showMissing} onClick={() => setShowMissing((o) => !o)} className="w-full flex items-center gap-3 px-3 py-2.5 text-left">
              <span className="flex-1 text-sm text-[#111b21]">
                {t('Not punched in yet today: {n}', { n: today.missing.length })}
                <span className="block text-xs text-[#667781]">{t('{n} of them can open chat and would get the reminder', { n: today.missing.filter((m) => m.in_chat).length })}</span>
              </span>
              <span className="shrink-0 text-sm font-medium text-[#008069]">{showMissing ? t('Hide') : t('Show')}</span>
            </button>
            {showMissing && (
              <ul className="px-3 pb-2.5 text-sm text-[#3b4a54] columns-1 sm:columns-2">
                {today.missing.map((m) => (
                  <li key={m.id} className="py-0.5 break-inside-avoid">{m.name}{m.in_chat ? '' : <span className="text-xs text-[#8696a0]"> · {t('not in chat')}</span>}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="grid sm:grid-cols-3 gap-3">
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Punch-in reminders at')}</span>
            <input value={punchIn} onChange={(e) => setPunchIn(e.target.value)} placeholder="10:00, 11:00" inputMode="text" aria-label={t('Punch-in reminders at')} className={`${field} w-full`} />
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('List to HR at')}</span>
            <input type="time" value={hrList} onChange={(e) => setHrList(e.target.value)} aria-label={t('List to HR at')} className={`${field} w-full`} />
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Check-out reminder at')}</span>
            <input type="time" value={punchOut} onChange={(e) => setPunchOut(e.target.value)} aria-label={t('Check-out reminder at')} className={`${field} w-full`} />
          </label>
        </div>
        <label className="flex items-center gap-2 text-sm text-[#111b21]">
          <input type="checkbox" className="h-4 w-4 accent-[#00a884]" checked={noLocation} onChange={(e) => setNoLocation(e.target.checked)} />
          {t('Tell a person when their punch was saved without location')}
        </label>
        <div>
          <span className="block text-xs font-medium text-[#008069] mb-1">{t('Who gets the list of people not punched in')}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            {hrPeople.map((id) => (
              <span key={id} className="flex items-center gap-1 rounded-full bg-[#e7fce3] text-[#0a6b4f] text-[13px] pl-2.5 pr-1 h-7">
                {personName(people, id)}
                <button type="button" aria-label={t('Remove')} onClick={() => setHrPeople(hrPeople.filter((x) => x !== id))} className="h-5 w-5 rounded-full hover:bg-black/10">×</button>
              </span>
            ))}
            <select
              value=""
              aria-label={t('Add a person')}
              onChange={(e) => { if (e.target.value && !hrPeople.includes(e.target.value)) setHrPeople([...hrPeople, e.target.value]) }}
              className={`${field} max-w-[220px]`}
            >
              <option value="">{t('Add a person')}</option>
              {staff.filter((p) => !hrPeople.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
          <p className="mt-1 text-xs text-[#667781]">
            {hrPeople.length === 0
              ? (rem.hr_people.length
                ? t('Nobody chosen: it goes to the people with the HR role ({names}).', { names: rem.hr_people.map((id) => personName(people, id)).join(', ') })
                : t('Nobody chosen, and nobody with the HR role can open chat yet: the list goes to no one.'))
              : t('Only people who can open chat receive it.')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={busy} onClick={saveReminders} className="rounded-full bg-[#00a884] text-white text-sm font-medium px-5 h-9 disabled:opacity-40">{t('Save')}</button>
          <button type="button" disabled={busy} onClick={() => void run(() => api.reminderTest('punch_in'), t('Sent. Look in your Hagerstone Bot chat.'))} className="rounded-full border border-[#00a884] text-[#008069] text-sm px-4 h-9 disabled:opacity-40">
            {t('Send me a sample')}
          </button>
        </div>
      </section>

      {/* ── task follow-ups ── */}
      <section className="space-y-3">
        <label className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
          <input
            type="checkbox"
            className="mt-1 h-4 w-4 accent-[#00a884]"
            checked={tasks.enabled}
            disabled={busy}
            onChange={() => {
              if (tasks.enabled || window.confirm(t('Switch task follow-ups on? People who can open chat will get a chat message for a new task, before it is due, every morning while it is late, and when it is approved or sent back.'))) {
                void run(async () => {
                  await api.setSetting('tasks_enabled', !tasks.enabled)
                  void refreshTasks()
                }, tasks.enabled ? t('Task follow-ups are off') : t('Task follow-ups are on'))
              }
            }}
          />
          <span>
            <span className="block text-sm font-medium text-[#111b21]">{t('Task follow-ups')}</span>
            <span className="block text-xs text-[#667781]">{t('New task: the person is told. The evening before and on the due morning: a reminder. Late: a reminder every working morning, the giver is told after 2 days, superadmins after 4. Finished with proof: the giver is told, and reminded if it waits 2 days.')}</span>
          </span>
        </label>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {stat('Tasks followed in chat', tasks.followed)}
          {stat('Waiting for approval', tasks.waiting)}
          {stat('Late', tasks.late)}
          {stat('Task messages sent today', sent(Object.keys(tasks.sent_today), tasks.sent_today))}
        </div>
        {tasks.older > 0 && (
          <p className="rounded-lg bg-[#fff8dc] text-[#54400a] text-xs px-3 py-2">
            {t('{n} older open tasks in the Hub are not shown in chat and nobody is reminded about them. To include them, choose an earlier start date below.', { n: tasks.older })}
          </p>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Morning reminder')}</span>
            <input type="time" value={morning} onChange={(e) => setMorning(e.target.value)} aria-label={t('Morning reminder')} className={`${field} w-full`} />
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Evening before')}</span>
            <input type="time" value={evening} onChange={(e) => setEvening(e.target.value)} aria-label={t('Evening before')} className={`${field} w-full`} />
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Weekly list on')}</span>
            <select value={weeklyDay} onChange={(e) => setWeeklyDay(Number(e.target.value))} aria-label={t('Weekly list on')} className={`${field} w-full`}>
              {DAYS.map((d, i) => <option key={d} value={i + 1}>{t(d)}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="block text-xs font-medium text-[#008069] mb-1">{t('Weekly list at')}</span>
            <input type="time" value={weekly} onChange={(e) => setWeekly(e.target.value)} aria-label={t('Weekly list at')} className={`${field} w-full`} />
          </label>
        </div>
        <label className="block max-w-[220px]">
          <span className="block text-xs font-medium text-[#008069] mb-1">{t('Follow tasks created from')}</span>
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label={t('Follow tasks created from')} className={`${field} w-full`} />
        </label>
        <p className="text-xs text-[#667781]">{t('Tasks made from a chat message are always followed. Other Hub tasks are followed when they were created on or after this date. Left empty, it becomes the day follow-ups are first switched on.')}</p>
        <button type="button" disabled={busy} onClick={saveTasks} className="rounded-full bg-[#00a884] text-white text-sm font-medium px-5 h-9 disabled:opacity-40">{t('Save')}</button>
      </section>
    </div>
  )
}
