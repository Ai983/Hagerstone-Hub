import { useEffect } from 'react'
import { toast } from 'sonner'
import { ArrowLeft, ChevronLeft, ChevronRight, Download } from 'lucide-react'
import { dayLabel, personName, timeShort } from '../lib/format'
import { downloadFile, useFileUrl } from '../lib/media'
import type { Attachment, Message, Person } from '../types'
import { Spinner } from './bits'
import { t } from '../i18n'

export interface ViewerItem {
  msg: Message
  att: Attachment
}

/**
 * A photo or video on the whole screen. Left / right (or the arrow keys) move
 * through the photos and videos of the chat that are loaded; Escape or the
 * phone's back button closes it.
 */
export function MediaViewer({ items, path, people, me, onClose, onShow }: {
  items: ViewerItem[]
  /** The file being shown. */
  path: string
  people: Record<string, Person>
  me: string
  onClose: () => void
  onShow: (path: string) => void
}) {
  const index = items.findIndex((i) => i.att.path === path)
  const item = index >= 0 ? items[index] : null
  const prev = index > 0 ? items[index - 1] : null
  const next = index >= 0 && index < items.length - 1 ? items[index + 1] : null
  const { url, failed } = useFileUrl(path, !!item)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft' && prev) onShow(prev.att.path)
      else if (e.key === 'ArrowRight' && next) onShow(next.att.path)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, onShow, prev, next])

  if (!item) return null
  const { msg, att } = item
  const video = msg.kind === 'video'

  return (
    <div role="dialog" aria-modal="true" aria-label={video ? t('Video') : t('Photo')} className="fixed inset-0 z-50 flex flex-col bg-[#0b141a] text-white">
      <header className="flex items-center gap-2 h-[60px] shrink-0 px-2 pt-[env(safe-area-inset-top)]">
        <button type="button" aria-label={t('Close')} onClick={onClose} className="h-10 w-10 rounded-full flex items-center justify-center hover:bg-white/10">
          <ArrowLeft size={22} />
        </button>
        <div className="flex-1 min-w-0">
          <div className="text-[15px] truncate">{msg.bot ?? personName(people, msg.sender_id, me)}</div>
          <div className="text-[12px] text-white/60">{dayLabel(msg.created_at)}, {timeShort(msg.created_at)}</div>
        </div>
        <button
          type="button"
          aria-label={t('Download')}
          title={t('Download')}
          onClick={() => void downloadFile(att).catch((e: Error) => toast.error(t(e.message)))}
          className="h-10 w-10 rounded-full flex items-center justify-center hover:bg-white/10"
        >
          <Download size={20} />
        </button>
      </header>

      <div className="relative flex-1 min-h-0 flex items-center justify-center" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
        {failed ? (
          <p className="text-sm text-white/70">{t('This file cannot be opened.')}</p>
        ) : !url ? (
          <Spinner />
        ) : video ? (
          <video key={path} src={url} controls autoPlay playsInline className="max-h-full max-w-full" />
        ) : (
          <img key={path} src={url} alt={att.name ?? t('Photo')} data-testid="chat-viewer-image" className="max-h-full max-w-full object-contain select-none" draggable={false} />
        )}

        {prev && (
          <button type="button" aria-label={t('Previous')} onClick={() => onShow(prev.att.path)} className="absolute left-2 top-1/2 -translate-y-1/2 h-11 w-11 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center">
            <ChevronLeft size={24} />
          </button>
        )}
        {next && (
          <button type="button" aria-label={t('Next')} onClick={() => onShow(next.att.path)} className="absolute right-2 top-1/2 -translate-y-1/2 h-11 w-11 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center">
            <ChevronRight size={24} />
          </button>
        )}
      </div>

      {msg.body && (
        <div className="shrink-0 max-h-[30%] overflow-y-auto px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] text-center text-[14.5px] leading-5 whitespace-pre-wrap break-words bg-black/40">
          {msg.body}
        </div>
      )}
    </div>
  )
}
