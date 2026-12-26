import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeft, FileText, Link2, Mic, Play } from 'lucide-react'
import { api } from '../lib/api'
import { dayLabel, personName } from '../lib/format'
import { downloadFile, formatBytes, formatDuration, useFileUrl } from '../lib/media'
import { useChat } from '../lib/store'
import type { Attachment, Message } from '../types'
import { IconButton, Spinner } from './bits'
import { MediaViewer, type ViewerItem } from './MediaViewer'
import { t } from '../i18n'

type Tab = 'media' | 'docs' | 'links'
const TABS: { key: Tab; label: string }[] = [
  { key: 'media', label: 'Media' },
  { key: 'docs', label: 'Docs' },
  { key: 'links', label: 'Links' },
]
const PAGE = 60
const URL_RE = /https?:\/\/[^\s<>"']+/gi

/** items = null until the first page has arrived */
interface Loaded { items: Message[] | null; more: boolean; failed: boolean }
const EMPTY: Loaded = { items: null, more: false, failed: false }

/** Every photo, video, document and link of one chat, newest first. Opened from the chat details. */
export function MediaGallery({ id, onClose }: { id: string; onClose: () => void }) {
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const [tab, setTab] = useState<Tab>('media')
  const [data, setData] = useState<Record<Tab, Loaded>>({ media: EMPTY, docs: EMPTY, links: EMPTY })
  const [older, setOlder] = useState(false)
  const [viewing, setViewing] = useState<string | null>(null)
  const state = data[tab]
  const now = { items: state.items ?? [], more: state.more, failed: state.failed, loading: (state.items === null && !state.failed) || older }

  // the first page of a tab, the first time it is opened
  const wanted = state.items === null && !state.failed
  useEffect(() => {
    if (!wanted) return
    let live = true
    api.listMedia(id, tab).then(
      (rows) => { if (live) setData((d) => ({ ...d, [tab]: { items: rows, more: rows.length >= PAGE, failed: false } })) },
      () => { if (live) setData((d) => ({ ...d, [tab]: { items: null, more: false, failed: true } })) },
    )
    return () => { live = false }
  }, [wanted, tab, id])

  const loadOlder = (which: Tab, before: number) => {
    setOlder(true)
    api.listMedia(id, which, before).then(
      (rows) => setData((d) => ({ ...d, [which]: { items: [...(d[which].items ?? []), ...rows], more: rows.length >= PAGE, failed: false } })),
      () => toast.error(t('Could not load. Check your connection and try again.')),
    ).finally(() => setOlder(false))
  }

  const visuals: ViewerItem[] = (data.media.items ?? []).flatMap((msg) => msg.attachments.map((att) => ({ msg, att }))).reverse()
  const last = now.items[now.items.length - 1]

  return (
    <div className="h-full flex flex-col bg-white" data-testid="media-gallery">
      <header className="flex items-center gap-2 bg-[#f0f2f5] h-[60px] shrink-0 px-2 border-b border-[#e9edef]">
        <IconButton label={t('Back')} onClick={onClose}><ArrowLeft size={20} /></IconButton>
        <h2 className="text-[16px] text-[#111b21]">{t('Media, links and docs')}</h2>
      </header>
      <div className="flex shrink-0 border-b border-[#e9edef]" role="tablist">
        {TABS.map((x) => (
          <button
            key={x.key}
            type="button"
            role="tab"
            aria-selected={tab === x.key}
            onClick={() => setTab(x.key)}
            className={`flex-1 h-11 text-sm font-medium border-b-2 ${tab === x.key ? 'border-[#00a884] text-[#008069]' : 'border-transparent text-[#667781]'}`}
          >
            {t(x.label)}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto">
        {tab === 'media' && (
          <div className="grid grid-cols-3 gap-0.5 p-0.5">
            {now.items.flatMap((msg) => msg.attachments.map((att) => (
              <Tile key={att.path} att={att} video={msg.kind === 'video'} onOpen={() => setViewing(att.path)} />
            )))}
          </div>
        )}
        {tab === 'docs' && now.items.map((msg) => msg.attachments.map((att) => (
          <button
            key={att.path}
            type="button"
            onClick={() => { void downloadFile(att).catch((e: Error) => toast.error(t(e.message))) }}
            className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-[#f5f6f6] border-b border-[#f0f2f5]"
          >
            <span className="h-10 w-10 shrink-0 rounded-lg bg-[#e9edef] flex items-center justify-center text-[#54656f]">
              {msg.kind === 'audio' ? <Mic size={20} /> : <FileText size={20} />}
            </span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15px] text-[#111b21] truncate">{msg.kind === 'audio' ? t('Voice message') : att.name ?? t('Document')}</span>
              <span className="block text-xs text-[#667781] truncate">
                {[msg.kind === 'audio' ? formatDuration(att.ms) : formatBytes(att.size), msg.bot ?? personName(people, msg.sender_id, me), dayLabel(msg.created_at)].filter(Boolean).join(' · ')}
              </span>
            </span>
          </button>
        )))}
        {tab === 'links' && now.items.map((msg) => (msg.body?.match(URL_RE) ?? []).map((url, i) => (
          <a
            key={msg.id + i}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-3 px-4 py-3 hover:bg-[#f5f6f6] border-b border-[#f0f2f5]"
          >
            <span className="h-10 w-10 shrink-0 rounded-lg bg-[#e9edef] flex items-center justify-center text-[#54656f]"><Link2 size={20} /></span>
            <span className="flex-1 min-w-0">
              <span className="block text-[15px] text-[#027eb5] truncate">{url}</span>
              <span className="block text-xs text-[#667781] truncate">{[msg.bot ?? personName(people, msg.sender_id, me), dayLabel(msg.created_at)].join(' · ')}</span>
            </span>
          </a>
        )))}

        {now.loading && <div className="flex justify-center py-6"><Spinner /></div>}
        {now.failed && <p className="text-center text-sm text-[#667781] py-8">{t('Could not load. Check your connection and try again.')}</p>}
        {!now.loading && !now.failed && now.items.length === 0 && (
          <p className="text-center text-sm text-[#667781] py-10 px-6">
            {tab === 'media' ? t('No photos or videos in this chat yet.') : tab === 'docs' ? t('No documents in this chat yet.') : t('No links in this chat yet.')}
          </p>
        )}
        {!now.loading && now.more && last && (
          <div className="flex justify-center py-4">
            <button type="button" onClick={() => { if (last.seq != null) loadOlder(tab, last.seq) }} className="text-sm text-[#008069] font-medium px-4 py-2 rounded-full hover:bg-[#f0f2f5]">
              {t('Show older')}
            </button>
          </div>
        )}
      </div>

      {viewing && <MediaViewer items={visuals} path={viewing} people={people} me={me} onClose={() => setViewing(null)} onShow={setViewing} />}
    </div>
  )
}

function Tile({ att, video, onOpen }: { att: Attachment; video: boolean; onOpen: () => void }) {
  // a video shows its small stored preview only; the film itself loads when it is opened
  const { url } = useFileUrl(att.path, !video)
  return (
    <button type="button" onClick={onOpen} aria-label={video ? t('Open video') : t('Open photo')} data-testid="gallery-tile" className="relative aspect-square overflow-hidden bg-[#cfd4d6]">
      {att.thumb && <img src={att.thumb} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover" />}
      {url && !video && <img src={url} alt={att.name ?? ''} loading="lazy" decoding="async" draggable={false} className="absolute inset-0 h-full w-full object-cover" />}
      {video && (
        <span className="absolute inset-0 flex items-center justify-center bg-black/20">
          <span className="h-10 w-10 rounded-full bg-black/50 text-white flex items-center justify-center"><Play size={20} /></span>
        </span>
      )}
      {video && !!att.ms && <span className="absolute bottom-1 right-1.5 text-[11px] text-white drop-shadow">{formatDuration(att.ms)}</span>}
    </button>
  )
}
