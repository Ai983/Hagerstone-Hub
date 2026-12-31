import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ClipboardCheck } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { createTask } from '../../lib/delegation'
import { t } from '../i18n'
import { api } from '../lib/api'
import { conversationTitle, personName, previewText } from '../lib/format'
import { useGroupMembers } from '../lib/hooks'
import { getAuthUid, linkTask, useChat } from '../lib/store'
import { putTask, refreshTasks } from '../lib/tasks'
import type { Conversation, Message } from '../types'

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Give a Hub task: from a message (msg + conv), or a new one from "My tasks".
 * The task is made by the Hub's normal task system (same table, same rules about
 * who may give a task to whom, same WhatsApp notice to the person). A task made
 * from a message leaves a task card on that message.
 */
export function TaskDialog({ msg, conv, onClose }: { msg?: Message; conv?: Conversation; onClose: () => void }) {
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const members = useGroupMembers(conv?.id ?? '', conv?.type === 'group')
  const [text, setText] = useState(() => (msg ? (msg.body?.trim() || previewText(msg)).slice(0, 500) : ''))
  const [date, setDate] = useState(today)
  const [time, setTime] = useState('')
  const [busy, setBusy] = useState(false)

  const options = useMemo(() => {
    // from a message: the people of that chat. A new task: any colleague.
    const ids = !conv ? Object.keys(people)
      : conv.type === 'group' ? (members ?? []).map((m) => m.employee_id) : [conv.other_id ?? '']
    return ids
      .filter((id) => id && id !== me && people[id]?.active)
      .map((id) => ({ id, name: personName(people, id) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [conv, members, people, me])

  // In a private chat the task is most likely for the other person; in a group, ask.
  const [forId, setForId] = useState(() => (conv?.type === 'dm' && conv.other_id && conv.other_id !== me ? conv.other_id : ''))
  const ready = text.trim().length > 0 && !!forId && !!date && !busy

  const create = async () => {
    const uid = getAuthUid()
    if (!ready || !uid) return
    setBusy(true)
    try {
      const person = forId === me ? { uid, role: people[me]?.role ?? '' } : await api.taskPerson(forId)
      const taskId = await createTask({
        title: text.trim(),
        description: conv ? t('From chat: {chat}', { chat: conversationTitle(conv, people, me) }) : '',
        type_code: '',
        task_date: date,
        role_group: person.role,
        assigned_to: person.uid,
        assigned_by: uid,
        project_id: conv?.project_id ?? null,
        on_behalf_of: null,
        due_time: time || null,
      })
      // the task exists either way; the card on the message and the notice in chat are extras
      if (msg) await linkTask(msg, taskId).catch(() => {})
      await api.taskTouch(taskId).then(putTask, () => {})
      void refreshTasks()
      toast.success(forId === me ? t('Task added to your list') : t('Task given to {name}', { name: personName(people, forId) }))
      onClose()
    } catch (e) {
      const err = e as { code?: string; message?: string }
      toast.error(
        err.code === '42501'
          ? t('The Hub does not allow you to give a task to this person. You can make it a task for yourself.')
          : t(err.message ?? 'The task could not be created'),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{msg ? t('Make a task') : t('New task')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80">{t('It goes into the Hub task list of the person you choose')}</DialogDescription>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <label className="block">
            <span className="block text-sm font-medium text-[#008069] mb-1">{t('Task')}</span>
            <textarea
              value={text}
              rows={4}
              maxLength={500}
              onChange={(e) => setText(e.target.value)}
              aria-label={t('Task')}
              className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 py-2 text-[15px] resize-none"
            />
          </label>
          <label className="block">
            <span className="block text-sm font-medium text-[#008069] mb-1">{t('For')}</span>
            <select
              value={forId}
              onChange={(e) => setForId(e.target.value)}
              aria-label={t('For')}
              className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 h-10 text-[15px] bg-white"
            >
              <option value="">{t('Choose a person')}</option>
              <option value={me}>{t('Myself')}</option>
              {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="block text-sm font-medium text-[#008069] mb-1">{t('Due date')}</span>
            <input
              type="date"
              value={date}
              min={today()}
              onChange={(e) => setDate(e.target.value)}
              aria-label={t('Due date')}
              className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 h-10 text-[15px]"
            />
          </label>
          <label className="block">
            <span className="block text-sm font-medium text-[#008069] mb-1">{t('Due time (if any)')}</span>
            <input
              type="time"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              aria-label={t('Due time (if any)')}
              className="w-full rounded-lg border border-[#d1d7db] focus:border-[#00a884] outline-none px-3 h-10 text-[15px]"
            />
          </label>
          <p className="text-xs text-[#667781]">{t('The person finishes it with proof (a photo, a file or a note). You then approve it or send it back.')}</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-[#e9edef] px-4 py-3 shrink-0">
          <button type="button" onClick={onClose} className="rounded-full px-5 h-10 text-sm font-medium text-[#008069] hover:bg-[#f0f2f5]">{t('Cancel')}</button>
          <button type="button" disabled={!ready} onClick={() => void create()} className="flex items-center gap-1.5 rounded-full px-6 h-10 text-sm font-medium bg-[#00a884] text-white disabled:opacity-40">
            <ClipboardCheck size={16} /> {t('Create task')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
