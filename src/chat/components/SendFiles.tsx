import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { FileText, SendHorizontal, X } from 'lucide-react'
import { extensionOf, forgetLocal, formatBytes, prepareFile, type Prepared } from '../lib/media'
import { Spinner } from './bits'
import { t } from '../i18n'

/**
 * The step between choosing files and sending them: look at what was picked,
 * take one out, add a caption, then send. Covers the chat while it is open.
 * The files it is given have already passed the size and type checks.
 */
export function SendFiles({ conversationId, title, files, asDocument, onClose, onSend }: {
  conversationId: string
  /** Who it is going to, shown at the top. */
  title: string
  files: File[]
  /** Send photos and videos as plain files, untouched (full quality). */
  asDocument: boolean
  onClose: () => void
  onSend: (ready: Prepared[], caption: string) => void
}) {
  const [ready, setReady] = useState<Prepared[] | null>(null)
  const [at, setAt] = useState(0)
  const [caption, setCaption] = useState('')
  const sent = useRef(false)
  const captionBox = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    let alive = true
    const made: Prepared[] = []
    void (async () => {
      for (const f of files) {
        try {
          const p = await prepareFile(f, conversationId, crypto.randomUUID(), asDocument)
          if (!alive) { forgetLocal(p.attachment.path); return }
          made.push(p)
        } catch {
          toast.error(t('"{name}" could not be read.', { name: f.name }))
        }
      }
      if (!alive) return
      if (made.length === 0) onClose()
      else {
        setReady([...made])
        captionBox.current?.focus()
      }
    })()
    return () => {
      alive = false
      if (!sent.current) for (const p of made) forgetLocal(p.attachment.path)
    }
    // the files are fixed for the life of this screen (the parent gives it a new key for a new pick)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const send = () => {
    if (!ready?.length) return
    sent.current = true
    onSend(ready, caption)
  }

  const remove = (i: number) => {
    if (!ready) return
    forgetLocal(ready[i].attachment.path)
    const next = ready.filter((_, k) => k !== i)
    if (next.length === 0) onClose()
    else {
      setReady(next)
      setAt(Math.min(at, next.length - 1))
    }
  }

  const cur = ready?.[Math.min(at, (ready?.length ?? 1) - 1)]

  return (
    <div role="dialog" aria-modal="true" aria-label={t('Send files')} className="absolute inset-0 z-20 flex flex-col bg-[#e9edef]">
      <header className="flex items-center gap-2 h-[60px] shrink-0 px-2 bg-[#f0f2f5] border-b border-[#e9edef]">
        <button type="button" aria-label={t('Cancel')} onClick={onClose} className="h-10 w-10 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5">
          <X size={22} />
        </button>
        <div className="flex-1 min-w-0 text-[15px] text-[#111b21] truncate">{t('Send to {name}', { name: title })}</div>
      </header>

      <div className="flex-1 min-h-0 flex items-center justify-center p-4">
        {!cur ? (
          <div className="flex flex-col items-center gap-3 text-sm text-[#54656f]"><Spinner />{t('Getting ready…')}</div>
        ) : cur.kind === 'image' ? (
          <img src={cur.localUrl} alt={cur.attachment.name ?? ''} className="max-h-full max-w-full object-contain rounded shadow" />
        ) : cur.kind === 'video' ? (
          <video key={cur.localUrl} src={cur.localUrl} controls playsInline className="max-h-full max-w-full rounded shadow bg-black" />
        ) : (
          <div className="flex flex-col items-center gap-3 text-center">
            <span className="h-24 w-20 rounded-lg bg-[#8696a0] text-white flex items-center justify-center"><FileText size={40} /></span>
            <span className="text-[15px] text-[#111b21] break-all max-w-xs">{cur.attachment.name}</span>
            <span className="text-[13px] text-[#667781]">
              {[extensionOf(cur.attachment.name ?? '').toUpperCase(), formatBytes(cur.attachment.size)].filter(Boolean).join(' · ')}
            </span>
          </div>
        )}
      </div>

      {ready && ready.length > 1 && (
        <div className="shrink-0 flex gap-2 overflow-x-auto px-3 pb-2 justify-start md:justify-center">
          {ready.map((p, i) => (
            <div key={p.messageId} className={`relative h-14 w-14 shrink-0 rounded-md overflow-hidden border-2 ${i === at ? 'border-[#00a884]' : 'border-transparent'}`}>
              <button type="button" aria-label={t('Show {name}', { name: p.attachment.name ?? t('file') })} onClick={() => setAt(i)} className="h-full w-full bg-[#cfd4d6] flex items-center justify-center text-[#54656f]">
                {p.kind === 'image' ? <img src={p.localUrl} alt="" className="h-full w-full object-cover" />
                  : p.attachment.thumb ? <img src={p.attachment.thumb} alt="" className="h-full w-full object-cover" />
                  : <FileText size={22} />}
              </button>
              <button type="button" aria-label={t('Remove {name}', { name: p.attachment.name ?? t('file') })} onClick={() => remove(i)} className="absolute top-0 right-0 h-5 w-5 rounded-bl-md bg-black/60 text-white flex items-center justify-center">
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="shrink-0 flex items-end gap-2 bg-[#f0f2f5] px-2 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]">
        <div className="flex-1 rounded-3xl bg-white px-4 py-2 min-h-[42px] flex">
          <textarea
            ref={captionBox}
            rows={1}
            value={caption}
            maxLength={4000}
            placeholder={t('Add a caption')}
            aria-label={t('Caption')}
            onChange={(e) => setCaption(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia('(pointer: coarse)').matches) {
                e.preventDefault()
                send()
              }
            }}
            className="flex-1 resize-none bg-transparent outline-none text-[15px] leading-[22px] text-[#111b21] placeholder:text-[#667781] max-h-28"
          />
        </div>
        <button
          type="button"
          aria-label={t('Send files')}
          disabled={!ready?.length}
          onClick={send}
          className="relative h-[42px] w-[42px] shrink-0 rounded-full bg-[#00a884] text-white flex items-center justify-center disabled:opacity-40 active:scale-95 transition"
        >
          <SendHorizontal size={20} />
          {ready && ready.length > 1 && (
            <span className="absolute -top-1.5 -right-1 min-w-5 h-5 px-1 rounded-full bg-white text-[#008069] text-xs font-medium flex items-center justify-center shadow">{ready.length}</span>
          )}
        </button>
      </div>
    </div>
  )
}
