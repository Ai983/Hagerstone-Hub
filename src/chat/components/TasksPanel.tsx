import { useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeft, CalendarClock, Check, ClipboardList, FileText, MessageSquareText, Paperclip, Plus, RotateCcw, X } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { cancelTask, submitTask, uploadAttachment, verifyTask } from '../../lib/delegation'
import { getLang, t } from '../i18n'
import { api } from '../lib/api'
import { personName } from '../lib/format'
import { formatBytes } from '../lib/media'
import { useChat } from '../lib/store'
import { dueText, isOpen, isWaiting, PILL, putTask, refreshTasks, taskPill, useTasks } from '../lib/tasks'
import type { MyTasks, Person, Task, TaskFile } from '../types'
import { Avatar, Spinner } from './bits'
import { TaskDialog } from './TaskDialog'

type Tab = 'todo' | 'given' | 'all'

/** What the Hub's proof storage accepts. */
const PROOF_TYPES = [
  'image/jpeg', 'image/jpg', 'image/png', 'application/pdf',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint', 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
]
const PROOF_MAX = 20 * 1024 * 1024
const PROOF_FILES = 5

/**
 * "My tasks": what I must do, what I gave to others, and (superadmin) everyone's.
 * Finishing a task needs proof; the person who gave it approves it or sends it back.
 * The task itself is a Hub task: the same one the Hub's own task screens show.
 */
export function TasksPanel({ focus, onFocus, onClose, onOpenMessage }: {
  /** 'open' = the list; otherwise the id of the task to show */
  focus: string
  onFocus: (taskId: string | null) => void
  onClose: () => void
  onOpenMessage: (conversationId: string, messageId: string) => void
}) {
  const me = useChat((s) => s.me) ?? ''
  const people = useChat((s) => s.people)
  const superadmin = useChat((s) => s.boot?.role === 'superadmin')
  const mine = useTasks((s) => s.mine)
  const version = useTasks((s) => s.version)
  const [tab, setTab] = useState<Tab>('todo')
  const [everyone, setEveryone] = useState<Task[] | null>(null)
  const [lone, setLone] = useState<{ id: string; task: Task | null } | null>(null)
  const [creating, setCreating] = useState(false)

  useEffect(() => {
    void refreshTasks()
  }, [])

  // Everyone's tasks are fetched only when that tab is looked at, and again when a task changes.
  useEffect(() => {
    if (tab !== 'all' || !superadmin) return
    let alive = true
    api.myTasks(true)
      .then((r) => { if (alive) setEveryone(r.tasks) })
      .catch((e: Error) => {
        toast.error(t(e.message))
        if (alive) setEveryone([])
      })
    return () => {
      alive = false
    }
  }, [tab, superadmin, version])

  const taskId = focus !== 'open' ? focus : null
  const known = taskId ? (mine?.tasks.find((x) => x.id === taskId) ?? everyone?.find((x) => x.id === taskId) ?? null) : null
  const loneTask = lone && lone.id === taskId ? lone.task : undefined

  // A task opened from a link that is in neither list (an older one, or somebody else's for a superadmin).
  useEffect(() => {
    if (!taskId || known || !mine || loneTask !== undefined) return
    let alive = true
    api.taskTouch(taskId)
      .then((task) => { if (alive) setLone({ id: taskId, task }) })
      .catch(() => { if (alive) setLone({ id: taskId, task: null }) })
    return () => {
      alive = false
    }
  }, [taskId, known, mine, loneTask])

  const shown = known ?? loneTask ?? null

  const groups = useMemo(() => {
    const all = tab === 'all' ? (everyone ?? []) : (mine?.tasks ?? [])
    const rows = tab === 'todo' ? all.filter((x) => x.to === me)
      : tab === 'given' ? all.filter((x) => x.by === me && x.to !== me)
        : all
    const late = (a: Task, b: Task) => b.late_days - a.late_days || a.due_date.localeCompare(b.due_date)
    const open = rows.filter(isOpen).sort(late)
    const waiting = rows.filter(isWaiting).sort((a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? ''))
    const done = rows.filter((x) => !isOpen(x) && !isWaiting(x)).sort((a, b) => (b.verified_at ?? b.created_at).localeCompare(a.verified_at ?? a.created_at))
    return tab === 'todo'
      ? [{ label: 'To do', rows: open }, { label: 'Waiting for approval', rows: waiting }, { label: 'Finished', rows: done }]
      : [{ label: tab === 'given' ? 'Check the proof' : 'Waiting for approval', rows: waiting }, { label: 'Not finished yet', rows: open }, { label: 'Finished', rows: done }]
  }, [tab, mine, everyone, me])

  const count = (which: Tab) => (mine?.tasks ?? []).filter((x) =>
    which === 'todo' ? x.to === me && isOpen(x) : x.by === me && x.to !== me && isWaiting(x)).length
  const tabs: { key: Tab; label: string; n?: number }[] = [
    { key: 'todo', label: 'To do', n: count('todo') },
    { key: 'given', label: 'Given by me', n: count('given') },
    ...(superadmin ? [{ key: 'all' as Tab, label: 'Everyone' }] : []),
  ]
  const loadingList = tab === 'all' ? everyone === null : mine === null
  const empty = !loadingList && groups.every((g) => g.rows.length === 0)

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-lg h-[90dvh] sm:h-[640px] max-h-[94dvh] flex flex-col overflow-hidden" data-testid="tasks-panel">
        <div className="bg-[#008069] text-white pl-2 pr-12 py-2 min-h-14 flex items-center gap-1 shrink-0">
          {taskId ? (
            <button type="button" aria-label={t('Back')} onClick={() => onFocus(null)} className="h-10 w-10 rounded-full flex items-center justify-center hover:bg-white/10">
              <ArrowLeft size={20} />
            </button>
          ) : <span className="w-2" />}
          <div className="min-w-0">
            <DialogTitle className="text-[17px] font-medium text-white">{taskId ? t('Task') : t('My tasks')}</DialogTitle>
            <DialogDescription className="text-xs text-white/80 truncate">
              {taskId ? t('Finish it with proof. The person who gave it approves it.') : t('Tasks given in chat and in the Hub')}
            </DialogDescription>
          </div>
        </div>

        {taskId ? (
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
            {!shown && (loneTask === null
              ? <p className="p-6 text-sm text-[#667781] text-center">{t('Task not found')}</p>
              : <div className="flex justify-center py-10"><Spinner /></div>)}
            {shown && mine && (
              <TaskDetail
                key={shown.id}
                task={shown}
                mine={mine}
                me={me}
                people={people}
                superadmin={!!superadmin}
                onChanged={(task) => {
                  putTask(task)
                  setLone((l) => (l && l.id === task.id ? { id: task.id, task } : l))
                }}
                onOpenMessage={onOpenMessage}
              />
            )}
          </div>
        ) : (
          <>
            <div className="flex items-center gap-1.5 px-3 py-2.5 border-b border-[#e9edef] shrink-0" role="tablist">
              {tabs.map((tb) => (
                <button
                  key={tb.key}
                  type="button"
                  role="tab"
                  aria-selected={tab === tb.key}
                  onClick={() => setTab(tb.key)}
                  className={`rounded-full px-3 h-8 text-[13px] leading-none whitespace-nowrap flex items-center gap-1.5 ${tab === tb.key ? 'bg-[#008069] text-white font-medium' : 'bg-[#f0f2f5] text-[#3b4a54]'}`}
                >
                  {t(tb.label)}
                  {!!tb.n && <span className={`rounded-full min-w-[18px] h-[18px] px-1 text-[11px] flex items-center justify-center ${tab === tb.key ? 'bg-white text-[#008069]' : 'bg-[#25d366] text-white'}`}>{tb.n}</span>}
                </button>
              ))}
              <span className="flex-1" />
              {mine?.can_give && (
                <button type="button" onClick={() => setCreating(true)} className="shrink-0 flex items-center gap-1 rounded-full bg-[#00a884] text-white text-[13px] font-medium px-3 h-8">
                  <Plus size={15} /> {t('New task')}
                </button>
              )}
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
              {loadingList && <div className="flex justify-center py-10"><Spinner /></div>}
              {empty && (
                <div className="flex flex-col items-center gap-3 px-8 py-14 text-center text-[#667781]">
                  <ClipboardList size={44} strokeWidth={1.2} className="text-[#8696a0]" />
                  <p className="text-sm">{tab === 'todo' ? t('Nothing to do right now.') : tab === 'given' ? t('You have not given any task.') : t('No tasks.')}</p>
                </div>
              )}
              {!loadingList && groups.map((g) => g.rows.length > 0 && (
                <section key={g.label}>
                  <h3 className="px-4 pt-3 pb-1 text-xs font-medium text-[#008069] uppercase tracking-wide">{t(g.label)} ({g.rows.length})</h3>
                  {g.rows.map((task) => <TaskRow key={task.id} task={task} tab={tab} me={me} people={people} onOpen={() => onFocus(task.id)} />)}
                </section>
              ))}
            </div>
          </>
        )}
        {creating && <TaskDialog onClose={() => setCreating(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function TaskRow({ task, tab, me, people, onOpen }: {
  task: Task
  tab: Tab
  me: string
  people: Record<string, Person>
  onOpen: () => void
}) {
  const pill = taskPill(task, me)
  const from = task.on_behalf_of || personName(people, task.by)
  const who = tab === 'todo' ? t('From {name}', { name: from })
    : tab === 'given' ? t('For {name}', { name: personName(people, task.to) })
      : t('{to}, from {by}', { to: personName(people, task.to), by: from })
  return (
    <button type="button" onClick={onOpen} data-testid="task-row" className="w-full flex items-start gap-3 px-4 py-2.5 text-left hover:bg-[#f5f6f6] border-b border-[#f0f2f5]">
      <Avatar id={tab === 'todo' ? task.by : task.to} name={personName(people, tab === 'todo' ? task.by : task.to)} size={38} />
      <span className="flex-1 min-w-0">
        <span className="block text-[14.5px] text-[#111b21] leading-[19px] line-clamp-2 break-words">{task.title}</span>
        <span className="flex items-center gap-2 mt-1 min-w-0">
          <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11.5px] font-medium ${PILL[pill.tone]}`}>{pill.text}</span>
          <span className="text-xs text-[#667781] truncate">{who}</span>
        </span>
      </span>
    </button>
  )
}

function TaskDetail({ task, mine, me, people, superadmin, onChanged, onOpenMessage }: {
  task: Task
  mine: MyTasks
  me: string
  people: Record<string, Person>
  superadmin: boolean
  onChanged: (task: Task) => void
  onOpenMessage: (conversationId: string, messageId: string) => void
}) {
  const [mode, setMode] = useState<'view' | 'proof' | 'back' | 'cancel'>('view')
  const [note, setNote] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [busy, setBusy] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  const pill = taskPill(task, me)
  const forMe = task.to === me
  const byMe = task.by === me
  // Who may approve or cancel is the Hub's rule, not the chat's.
  const hubSays = mine.approve_all || (!!mine.head_of && mine.head_of === task.team)
  const mayJudge = isWaiting(task) && !forMe && (byMe || superadmin)
  const canCancel = isOpen(task) && byMe && !forMe && hubSays

  const run = async (work: () => Promise<void>, done: string) => {
    setBusy(true)
    try {
      await work()
      onChanged(await api.taskTouch(task.id))
      toast.success(done)
      setMode('view')
      setNote('')
      setFiles([])
    } catch (e) {
      toast.error(t((e as Error).message || 'Something went wrong'))
      // the task may have changed under us (someone else acted first): show what is true now
      void api.taskTouch(task.id).then(onChanged, () => undefined)
    } finally {
      setBusy(false)
    }
  }

  const pick = (list: FileList | null) => {
    const next = [...files]
    for (const f of Array.from(list ?? [])) {
      if (!PROOF_TYPES.includes(f.type)) toast.error(t('{name} cannot be attached. Use a photo, a PDF, an Excel or a PowerPoint file.', { name: f.name }))
      else if (f.size > PROOF_MAX) toast.error(t('{name} is bigger than 20 MB', { name: f.name }))
      else if (next.length >= PROOF_FILES) toast.error(t('At most 5 files'))
      else next.push(f)
    }
    setFiles(next)
    if (picker.current) picker.current.value = ''
  }

  const sendProof = () => run(async () => {
    const attachments: TaskFile[] = []
    for (const f of files) attachments.push(await uploadAttachment(task.id, f))
    await submitTask({ task_id: task.id, text: note.trim() || 'Proof attached.', attachments })
  }, t('Proof sent. It now waits for approval.'))

  const approve = () => run(() => verifyTask({ task_id: task.id, decision: 'approve' }), t('Task approved'))
  const sendBack = () => run(() => verifyTask({ task_id: task.id, decision: 'reject', reject_reason: note.trim() }), t('Task sent back'))
  const cancel = () => run(async () => {
    await cancelTask(task.id, note.trim())
    const now = await api.taskTouch(task.id)
    if (now.status !== 'cancelled') throw new Error('The Hub did not allow this')
  }, t('Task cancelled'))

  const row = (label: string, value: React.ReactNode) => (
    <div className="flex gap-3 py-1.5 text-sm">
      <span className="w-16 shrink-0 text-[#667781]">{t(label)}</span>
      <span className="flex-1 min-w-0 text-[#111b21] break-words">{value}</span>
    </div>
  )

  return (
    <div className="p-4 sm:p-5 space-y-4" data-testid="task-detail">
      <div>
        <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${PILL[pill.tone]}`}>{pill.text}</span>
        <h3 className="mt-2 text-[17px] leading-[23px] font-medium text-[#111b21] whitespace-pre-wrap break-words">{task.title}</h3>
      </div>

      <div className="rounded-xl bg-[#f7f8fa] px-3 py-1.5">
        {row('From', task.on_behalf_of || personName(people, task.by, me))}
        {row('For', personName(people, task.to, me))}
        {row('Due', <span className="inline-flex items-center gap-1.5"><CalendarClock size={14} className="text-[#667781]" />{dueText(task, getLang())}</span>)}
        {task.description && row('Details', <span className="whitespace-pre-wrap">{task.description}</span>)}
      </div>

      {task.conversation_id && task.message_id && (
        <button type="button" onClick={() => onOpenMessage(task.conversation_id!, task.message_id!)} className="flex items-center gap-2 text-sm font-medium text-[#008069]">
          <MessageSquareText size={16} /> {t('Open the message')}
        </button>
      )}

      {task.reason && (isOpen(task) || task.status === 'cancelled') && (
        <div className="rounded-xl bg-[#fde8e8] text-[#7a1b12] px-3 py-2.5 text-sm">
          <div className="font-medium flex items-center gap-1.5"><RotateCcw size={14} /> {task.status === 'cancelled' ? t('Cancelled') : t('Sent back')}</div>
          <div className="mt-0.5 whitespace-pre-wrap break-words">{task.reason}</div>
        </div>
      )}

      {task.proof && !isOpen(task) && (
        <div className="rounded-xl border border-[#e9edef] px-3 py-2.5" data-testid="task-proof">
          <div className="text-xs font-medium text-[#008069] uppercase tracking-wide">{t('Proof')}</div>
          {task.proof.text && <p className="mt-1 text-sm text-[#111b21] whitespace-pre-wrap break-words">{task.proof.text}</p>}
          {!!task.proof.files?.length && (
            <div className="mt-2 flex flex-wrap gap-2">
              {task.proof.files.map((f, i) => (/^image\//.test(f.type) ? (
                <a key={i} href={f.url} target="_blank" rel="noopener noreferrer" title={f.name}>
                  <img src={f.url} alt={f.name} loading="lazy" className="h-24 w-24 rounded-lg object-cover bg-[#f0f2f5]" />
                </a>
              ) : (
                <a key={i} href={f.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-2 rounded-lg bg-[#f0f2f5] px-3 py-2 text-sm text-[#111b21] no-underline max-w-full">
                  <FileText size={18} className="shrink-0 text-[#54656f]" />
                  <span className="truncate">{f.name}</span>
                  <span className="shrink-0 text-xs text-[#667781]">{formatBytes(f.size)}</span>
                </a>
              )))}
            </div>
          )}
          <div className="mt-1.5 text-xs text-[#8696a0]">{new Date(task.proof.at).toLocaleString(getLang() === 'hi' ? 'hi-IN' : 'en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</div>
        </div>
      )}

      {/* ── what I can do now ── */}
      {mode === 'view' && forMe && isOpen(task) && (
        <button type="button" onClick={() => setMode('proof')} className="w-full flex items-center justify-center gap-2 rounded-full bg-[#00a884] text-white text-[15px] font-medium h-11">
          <Check size={18} /> {t('Done, attach proof')}
        </button>
      )}

      {mode === 'proof' && (
        <div className="rounded-xl border border-[#00a884] p-3 space-y-3">
          <textarea
            value={note}
            rows={3}
            maxLength={1000}
            autoFocus
            onChange={(e) => setNote(e.target.value)}
            placeholder={t('What did you do? Write a short note')}
            aria-label={t('What did you do? Write a short note')}
            className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 py-2 text-[15px] resize-none"
          />
          {files.map((f, i) => (
            <div key={i} className="flex items-center gap-2 rounded-lg bg-[#f0f2f5] px-3 py-2 text-sm">
              <Paperclip size={15} className="shrink-0 text-[#54656f]" />
              <span className="flex-1 min-w-0 truncate">{f.name}</span>
              <span className="shrink-0 text-xs text-[#667781]">{formatBytes(f.size)}</span>
              <button type="button" aria-label={t('Remove')} disabled={busy} onClick={() => setFiles(files.filter((_, j) => j !== i))} className="shrink-0 text-[#54656f]"><X size={16} /></button>
            </div>
          ))}
          <input ref={picker} type="file" multiple hidden accept={PROOF_TYPES.join(',')} onChange={(e) => pick(e.target.files)} data-testid="proof-files" />
          <button type="button" disabled={busy} onClick={() => picker.current?.click()} className="flex items-center gap-2 text-sm font-medium text-[#008069]">
            <Paperclip size={16} /> {t('Add a photo or file')}
          </button>
          <p className="text-xs text-[#667781]">{t('Photos (JPG, PNG), PDF, Excel or PowerPoint, up to 20 MB each. A note or a file is needed.')}</p>
          <div className="flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={() => setMode('view')} className="rounded-full px-4 h-10 text-sm font-medium text-[#008069]">{t('Cancel')}</button>
            <button type="button" disabled={busy || (!note.trim() && files.length === 0)} onClick={() => void sendProof()} className="rounded-full px-5 h-10 text-sm font-medium bg-[#00a884] text-white disabled:opacity-40">
              {busy ? t('Sending…') : t('Send proof')}
            </button>
          </div>
        </div>
      )}

      {mode === 'view' && mayJudge && (hubSays ? (
        <div className="flex gap-2">
          <button type="button" disabled={busy} onClick={() => { setNote(''); setMode('back') }} className="flex-1 rounded-full border border-[#d92d20] text-[#b42318] text-[15px] font-medium h-11 disabled:opacity-40">
            {t('Send back')}
          </button>
          <button type="button" disabled={busy} onClick={() => void approve()} className="flex-1 flex items-center justify-center gap-2 rounded-full bg-[#00a884] text-white text-[15px] font-medium h-11 disabled:opacity-40">
            <Check size={18} /> {t('Approve')}
          </button>
        </div>
      ) : (
        <p className="rounded-xl bg-[#fff3c4] text-[#54400a] px-3 py-2.5 text-sm">
          {t('Only a Hub admin or the head of this team can approve a task. Ask a superadmin to approve it.')}
        </p>
      ))}

      {(mode === 'back' || mode === 'cancel') && (
        <div className="rounded-xl border border-[#d92d20] p-3 space-y-3">
          <textarea
            value={note}
            rows={3}
            maxLength={500}
            autoFocus
            onChange={(e) => setNote(e.target.value)}
            placeholder={mode === 'back' ? t('Why are you sending it back?') : t('Why is the task cancelled?')}
            aria-label={mode === 'back' ? t('Why are you sending it back?') : t('Why is the task cancelled?')}
            className="w-full rounded-lg border border-[#d1d7db] focus:border-[#d92d20] outline-none px-3 py-2 text-[15px] resize-none"
          />
          <div className="flex justify-end gap-2">
            <button type="button" disabled={busy} onClick={() => setMode('view')} className="rounded-full px-4 h-10 text-sm font-medium text-[#54656f]">{t('Cancel')}</button>
            <button type="button" disabled={busy || !note.trim()} onClick={() => void (mode === 'back' ? sendBack() : cancel())} className="rounded-full px-5 h-10 text-sm font-medium bg-[#d92d20] text-white disabled:opacity-40">
              {mode === 'back' ? t('Send back') : t('Cancel task')}
            </button>
          </div>
        </div>
      )}

      {mode === 'view' && canCancel && (
        <button type="button" onClick={() => { setNote(''); setMode('cancel') }} className="text-sm text-[#b42318]">{t('Cancel task')}</button>
      )}
    </div>
  )
}
