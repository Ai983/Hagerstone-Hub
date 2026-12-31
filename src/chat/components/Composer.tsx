import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { BarChart3, Camera, Check, Clock, FileText, Image as ImageIcon, Mic, Paperclip, Pencil, Reply, SendHorizontal, Smile, Users, X } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { conversationTitle, extractMentions, mentionQueryAt, personName, previewText, type MentionCandidate } from '../lib/format'
import { editMessage, sendText, useChat } from '../lib/store'
import type { Prepared } from '../lib/media'
import type { Conversation, Message } from '../types'
import { Avatar } from './bits'
import { EmojiPanel } from './EmojiPanel'
import { ScheduleDialog } from './ScheduleDialog'
import { VoiceRecorder } from './VoiceRecorder'
import { t } from '../i18n'

/** Text typed but not sent, kept per chat while the app is open. */
const drafts = new Map<string, string>()
const ALL: MentionCandidate = { id: '__all__', name: 'all' }
const isTouch = () => window.matchMedia('(pointer: coarse)').matches

export function Composer({ conv, plain, memberIds, replyTo, editing, onCancelReply, onCancelEdit, onTyping, onSent, onFiles, onVoice, onPoll }: {
  conv: Conversation
  /** Text and voice only: no files, polls or scheduled messages (the Hagerstone AI chat). */
  plain?: boolean
  /** Members of the group, for @mentions. Empty in a private chat. */
  memberIds: string[]
  replyTo: Message | null
  editing: Message | null
  onCancelReply: () => void
  onCancelEdit: () => void
  onTyping: () => void
  onSent: () => void
  /** Files were chosen, pasted or photographed. asDocument = send untouched, as a file. */
  onFiles: (files: File[], asDocument: boolean) => void
  /** A voice message was recorded and should be sent. */
  onVoice: (voice: Prepared) => void
  /** Open the "create poll" screen. */
  onPoll: () => void
}) {
  const me = useChat((s) => s.me) ?? ''
  const people = useChat((s) => s.people)
  const maxChars = useChat((s) => s.boot?.max_body_chars) ?? 8000
  // polls are made by superadmins and chat admins only; everyone can vote
  const workTools = useChat((s) => s.boot?.role === 'superadmin' || s.boot?.role === 'admin')
  const [text, setText] = useState(() => drafts.get(conv.id) ?? '')
  const [caret, setCaret] = useState(0)
  const [picked, setPicked] = useState<MentionCandidate[]>([])
  const [hiState, setHiState] = useState({ q: '', i: 0 })
  const [saving, setSaving] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const pickMedia = useRef<HTMLInputElement>(null)
  const pickDocument = useRef<HTMLInputElement>(null)
  const pickCamera = useRef<HTMLInputElement>(null)
  const [recording, setRecording] = useState(false)
  const [scheduling, setScheduling] = useState(false)
  const [emojiOpen, setEmojiOpen] = useState(false)
  /** Puts an emoji where the typing position is, and keeps the position right after it. */
  const insertEmoji = (emoji: string) => {
    const el = ref.current
    const from = el ? el.selectionStart : text.length
    const to = el ? el.selectionEnd : from
    const next = text.slice(0, from) + emoji + text.slice(to)
    if (next.length > maxChars) return
    setText(next)
    setCaret(from + emoji.length)
    if (!editing) drafts.set(conv.id, next)
    requestAnimationFrame(() => {
      if (!isTouch()) el?.focus() // on a phone this would pop the keyboard over the panel
      el?.setSelectionRange(from + emoji.length, from + emoji.length)
    })
  }
  const pickedFiles = (e: React.ChangeEvent<HTMLInputElement>, asDocument: boolean) => {
    const files = [...(e.target.files ?? [])]
    e.target.value = '' // so choosing the same file again still counts as a change
    if (files.length) onFiles(files, asDocument)
  }

  // Entering edit mode loads the message into the box; leaving it restores the draft.
  const editKey = editing?.id ?? null
  const [shownEditKey, setShownEditKey] = useState<string | null>(null)
  if (editKey !== shownEditKey) {
    setShownEditKey(editKey)
    if (editing) {
      setText(editing.body ?? '')
      setPicked(editing.mentions.map((id) => ({ id, name: people[id]?.name ?? '' })).filter((p) => p.name))
    } else {
      setText(drafts.get(conv.id) ?? '')
      setPicked([])
    }
  }
  useEffect(() => {
    ref.current?.focus()
  }, [editKey])

  useEffect(() => {
    if (replyTo) ref.current?.focus()
  }, [replyTo])

  // Grow with the text, up to about six lines. Also put the cursor where a picked @mention
  // left it, in the same step as the text change, so fast typing can never land elsewhere.
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 140) + 'px'
    const pos = pendingCaret.current
    if (pos != null) {
      pendingCaret.current = null
      el.focus()
      el.setSelectionRange(pos, pos)
    }
  }, [text])

  const candidates = useMemo<MentionCandidate[]>(() => {
    if (conv.type !== 'group') return []
    const list = memberIds
      .filter((id) => id !== me && people[id]?.active)
      .map((id) => ({ id, name: people[id].name }))
      .sort((a, b) => a.name.localeCompare(b.name))
    return [ALL, ...list]
  }, [conv.type, memberIds, people, me])

  const mq = candidates.length ? mentionQueryAt(text, caret) : null
  const options = mq
    ? candidates.filter((c) => c.name.toLowerCase().includes(mq.query.toLowerCase())).slice(0, 8)
    : []
  // The highlighted name goes back to the first one whenever the typed part changes.
  const hi = mq && hiState.q === mq.query ? Math.min(hiState.i, Math.max(options.length - 1, 0)) : 0
  const setHi = (next: (h: number) => number) => setHiState({ q: mq?.query ?? '', i: next(hi) })

  const choose = (c: MentionCandidate) => {
    if (!mq) return
    const next = text.slice(0, mq.start) + '@' + c.name + ' ' + text.slice(caret)
    const pos = mq.start + c.name.length + 2
    pendingCaret.current = pos
    setText(next)
    setCaret(pos)
    if (c.id !== ALL.id) setPicked((p) => (p.some((x) => x.id === c.id) ? p : [...p, c]))
  }

  const submit = async () => {
    const body = text.trim()
    if (!body || saving) return
    if (body.length > maxChars) {
      toast.error(t('Message is too long ({n} of {max} characters).', { n: body.length, max: maxChars }))
      return
    }
    const { ids, all } = extractMentions(body, picked)
    if (editing) {
      setSaving(true)
      try {
        await editMessage(editing, body, ids)
        onCancelEdit()
      } catch (e) {
        toast.error(t((e as Error).message))
      } finally {
        setSaving(false)
      }
      return
    }
    sendText(conv.id, body, { replyTo, mentions: ids, mentionAll: all })
    setText('')
    setPicked([])
    drafts.delete(conv.id)
    onCancelReply()
    onSent()
    ref.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (options.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => (h + 1) % options.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => (h - 1 + options.length) % options.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(options[hi]); return }
    }
    if (e.key === 'Escape') {
      if (editing) onCancelEdit()
      else if (replyTo) onCancelReply()
      return
    }
    // Computer: Enter sends, Shift+Enter makes a new line. Phone: Enter is a new line, the button sends.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isTouch()) {
      e.preventDefault()
      void submit()
    }
  }

  const bar = editing ?? replyTo

  if (recording && !editing) {
    return (
      <VoiceRecorder
        conversationId={conv.id}
        onCancel={() => setRecording(false)}
        onDone={(voice) => {
          setRecording(false)
          onVoice(voice)
        }}
      />
    )
  }

  return (
    <div className="relative bg-[#f0f2f5] px-2 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]">
      {options.length > 0 && (
        <div role="listbox" aria-label={t('Mention someone')} className="absolute bottom-full left-2 right-2 mb-1 max-h-64 overflow-y-auto rounded-xl bg-white shadow-lg border border-[#e9edef]">
          {options.map((c, i) => (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={i === hi}
              onMouseDown={(e) => { e.preventDefault(); choose(c) }}
              className={`w-full flex items-center gap-3 px-3 py-2 text-left ${i === hi ? 'bg-[#f0f2f5]' : ''}`}
            >
              {c.id === ALL.id ? (
                <span className="h-8 w-8 rounded-full bg-[#00a884] text-white flex items-center justify-center"><Users size={16} /></span>
              ) : (
                <Avatar id={c.id} name={c.name} size={32} />
              )}
              <span className="text-sm text-[#111b21]">{c.id === ALL.id ? t('all (everyone in this group)') : c.name}</span>
            </button>
          ))}
        </div>
      )}

      {bar && (
        <div className="flex items-center gap-2 mb-1.5 ml-1 mr-12 rounded-lg bg-white border-l-4 border-[#00a884] px-3 py-1.5">
          {editing ? <Pencil size={16} className="text-[#00a884] shrink-0" /> : <Reply size={16} className="text-[#00a884] shrink-0" />}
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-medium text-[#008069]">
              {editing ? t('Edit message') : personName(people, bar.sender_id, me)}
            </div>
            <div className="text-[13px] text-[#667781] truncate">{previewText(bar)}</div>
          </div>
          <button type="button" aria-label={t('Cancel')} onClick={editing ? onCancelEdit : onCancelReply}>
            <X size={18} className="text-[#54656f]" />
          </button>
        </div>
      )}

      <input ref={pickMedia} type="file" accept="image/*,video/*" multiple hidden data-testid="pick-media" onChange={(e) => pickedFiles(e, false)} />
      <input ref={pickDocument} type="file" multiple hidden data-testid="pick-document" onChange={(e) => pickedFiles(e, true)} />
      <input ref={pickCamera} type="file" accept="image/*" capture="environment" hidden onChange={(e) => pickedFiles(e, false)} />

      {emojiOpen && <div className="mb-1.5"><EmojiPanel onPick={insertEmoji} /></div>}

      <div className="flex items-end gap-1.5">
        {!editing && !plain && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t('Attach')} title={t('Attach')} className="h-[42px] w-[42px] shrink-0 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5">
                <Paperclip size={22} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="top" className="w-52">
              <DropdownMenuItem onSelect={() => pickMedia.current?.click()}>
                <ImageIcon size={18} className="mr-2 text-[#007bfc]" /> {t('Photos and videos')}
              </DropdownMenuItem>
              {isTouch() && (
                <DropdownMenuItem onSelect={() => pickCamera.current?.click()}>
                  <Camera size={18} className="mr-2 text-[#ff2e74]" /> {t('Camera')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => pickDocument.current?.click()}>
                <FileText size={18} className="mr-2 text-[#7f66ff]" /> {t('Document')}
              </DropdownMenuItem>
              {workTools && (
                <DropdownMenuItem onSelect={onPoll}>
                  <BarChart3 size={18} className="mr-2 text-[#ffa800]" /> {t('Poll')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => setScheduling(true)}>
                <Clock size={18} className="mr-2 text-[#00a884]" /> {t('Schedule message')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <div className="flex-1 rounded-3xl bg-white pl-2 pr-4 py-2 min-h-[42px] flex items-end gap-1">
          <button
            type="button"
            aria-label={emojiOpen ? t('Close emoji') : t('Emoji')}
            title={t('Emoji')}
            aria-expanded={emojiOpen}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setEmojiOpen((o) => !o)}
            className={`h-[26px] w-[30px] shrink-0 rounded-full flex items-center justify-center ${emojiOpen ? 'text-[#00a884]' : 'text-[#54656f]'}`}
          >
            <Smile size={22} />
          </button>
          <textarea
            ref={ref}
            rows={1}
            value={text}
            placeholder={plain ? t('Ask a question') : t('Type a message')}
            aria-label={plain ? t('Ask a question') : t('Type a message')}
            onChange={(e) => {
              setText(e.target.value)
              setCaret(e.target.selectionStart)
              if (!editing) {
                drafts.set(conv.id, e.target.value)
                if (e.target.value) onTyping()
              }
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              // a copied screenshot or file is sent as an attachment, not pasted as text
              const files = [...e.clipboardData.files]
              if (files.length && !editing) {
                e.preventDefault()
                onFiles(files, false)
              }
            }}
            className="flex-1 min-w-0 resize-none bg-transparent outline-none text-[15px] leading-[22px] text-[#111b21] placeholder:text-[#667781]"
          />
        </div>
        {!text.trim() && !editing ? (
          // nothing typed: the round button records a voice message, as in WhatsApp
          <button
            type="button"
            aria-label={t('Record voice message')}
            title={t('Record voice message')}
            onClick={() => setRecording(true)}
            className="h-[42px] w-[42px] shrink-0 rounded-full bg-[#00a884] text-white flex items-center justify-center active:scale-95 transition"
          >
            <Mic size={20} />
          </button>
        ) : (
          <button
            type="button"
            aria-label={editing ? t('Save edit') : t('Send')}
            disabled={!text.trim() || saving}
            // keep the phone keyboard open when tapping send
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void submit()}
            className="h-[42px] w-[42px] shrink-0 rounded-full bg-[#00a884] text-white flex items-center justify-center disabled:opacity-40 active:scale-95 transition"
          >
            {editing ? <Check size={20} /> : <SendHorizontal size={20} />}
          </button>
        )}
      </div>

      {scheduling && (() => {
        const m = extractMentions(text.trim(), picked)
        return (
          <ScheduleDialog
            conversationId={conv.id}
            title={conversationTitle(conv, people, me)}
            initialText={text.trim()}
            mentions={m.ids}
            mentionAll={m.all}
            onClose={() => setScheduling(false)}
            onScheduled={() => {
              setText('')
              setPicked([])
              drafts.delete(conv.id)
            }}
          />
        )
      })()}
    </div>
  )
}
