import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Download, FileText, Pause, Play, X } from 'lucide-react'
import {
  downloadFile, extensionOf, fileUrl, formatBytes, formatDuration, useFileUrl, useUploadProgress,
} from '../lib/media'
import { cancelSend } from '../lib/store'
import type { Attachment, Message } from '../types'
import { t } from '../i18n'

/** Round progress ring with a cancel cross, shown on a file that is still uploading. */
function UploadRing({ msg, dark = true }: { msg: Message; dark?: boolean }) {
  const p = useUploadProgress(msg.id)
  const r = 19
  const c = 2 * Math.PI * r
  return (
    <button
      type="button"
      aria-label={t('Cancel sending')}
      title={t('Cancel')}
      onClick={(e) => { e.stopPropagation(); void cancelSend(msg) }}
      className={`relative h-12 w-12 rounded-full flex items-center justify-center ${dark ? 'bg-black/50 text-white' : 'bg-black/10 text-[#54656f]'}`}
    >
      <svg viewBox="0 0 44 44" className={`absolute inset-0 h-full w-full -rotate-90 ${p == null ? 'animate-spin' : ''}`}>
        <circle cx="22" cy="22" r={r} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
        <circle
          cx="22" cy="22" r={r} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - (p ?? 0.25))}
        />
      </svg>
      <X size={18} />
    </button>
  )
}

/** A photo or a video inside a bubble. Its box has the right shape before the picture arrives, so the chat never jumps. */
export function VisualAttachment({ msg, att, onOpen }: { msg: Message; att: Attachment; onOpen: (path: string) => void }) {
  const video = msg.kind === 'video'
  const { url, failed } = useFileUrl(att.path)
  const [loaded, setLoaded] = useState(false)
  const ratio = Math.min(Math.max((att.w && att.h ? att.w / att.h : 4 / 3), 0.62), 2.2)
  const sending = msg.local === 'sending'

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={video ? t('Open video') : t('Open photo')}
      data-testid="chat-media"
      data-loaded={loaded ? 'yes' : 'no'}
      onClick={() => { if (!sending) onOpen(att.path) }}
      onKeyDown={(e) => { if (e.key === 'Enter' && !sending) onOpen(att.path) }}
      className="relative overflow-hidden rounded-md bg-[#cfd4d6] cursor-pointer"
      style={{ width: 'min(330px, 68vw)', aspectRatio: String(ratio) }}
    >
      {att.thumb && <img src={att.thumb} alt="" aria-hidden className="absolute inset-0 h-full w-full object-cover blur-md scale-110" />}
      {url && !video && (
        <img
          src={url}
          alt={att.name ?? t('Photo')}
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setLoaded(true)}
          className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ${loaded ? 'opacity-100' : 'opacity-0'}`}
        />
      )}
      {url && video && (
        <video
          src={`${url}#t=0.1`}
          muted
          playsInline
          preload="metadata"
          onLoadedData={() => setLoaded(true)}
          className={`absolute inset-0 h-full w-full object-cover pointer-events-none transition-opacity duration-200 ${loaded ? 'opacity-100' : 'opacity-0'}`}
        />
      )}
      <div className="absolute inset-0 flex items-center justify-center">
        {sending ? <UploadRing msg={msg} />
          : failed ? <span className="rounded-full bg-black/55 text-white text-xs px-3 py-1.5">{t('Cannot be opened')}</span>
          : video ? <span className="h-12 w-12 rounded-full bg-black/50 text-white flex items-center justify-center"><Play size={22} className="ml-0.5" fill="currentColor" /></span>
          : null}
      </div>
      {video && att.ms != null && (
        <span className="absolute left-1.5 bottom-1.5 rounded bg-black/55 text-white text-[11px] px-1.5 py-0.5">{formatDuration(att.ms)}</span>
      )}
    </div>
  )
}

const EXT_COLOR: Record<string, string> = {
  pdf: '#e5484d', doc: '#3b82f6', docx: '#3b82f6', xls: '#16a34a', xlsx: '#16a34a', csv: '#16a34a',
  ppt: '#ea580c', pptx: '#ea580c', dwg: '#7c3aed', dxf: '#7c3aed', zip: '#a16207', rar: '#a16207',
}

/** A document: icon, name, size, and a tap to save it. */
export function FileAttachment({ msg, att, mine }: { msg: Message; att: Attachment; mine: boolean }) {
  const ext = extensionOf(att.name ?? att.path)
  const sending = msg.local === 'sending'
  const save = () => {
    if (sending) return
    void downloadFile(att).catch((e: Error) => toast.error(t(e.message)))
  }
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={t('Download {name}', { name: att.name ?? t('file') })}
      data-testid="chat-file"
      onClick={save}
      onKeyDown={(e) => { if (e.key === 'Enter') save() }}
      className={`flex items-center gap-3 rounded-md px-2.5 py-2.5 cursor-pointer ${mine ? 'bg-[#d1f4cc]' : 'bg-[#f5f6f6]'}`}
      style={{ width: 'min(330px, 68vw)' }}
    >
      <span className="relative h-11 w-9 shrink-0 rounded flex items-center justify-center text-white" style={{ background: EXT_COLOR[ext] ?? '#8696a0' }}>
        <FileText size={20} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[14px] leading-5 text-[#111b21] truncate">{att.name ?? t('File')}</span>
        <span className="block text-[12px] leading-4 text-[#667781]">
          {[ext.toUpperCase(), formatBytes(att.size)].filter(Boolean).join(' · ')}
        </span>
      </span>
      {sending ? <UploadRing msg={msg} dark={false} /> : (
        <span className="h-9 w-9 shrink-0 rounded-full border border-[#8696a0]/50 text-[#54656f] flex items-center justify-center">
          <Download size={18} />
        </span>
      )}
    </div>
  )
}

/** Only one sound plays at a time: starting another stops the first. */
let playing: HTMLAudioElement | null = null

/** A sound file or voice note: play / pause, a bar to move along it, and the time. */
export function AudioAttachment({ msg, att }: { msg: Message; att: Attachment }) {
  const audio = useRef<HTMLAudioElement | null>(null)
  const [on, setOn] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pos, setPos] = useState(0)
  const [length, setLength] = useState((att.ms ?? 0) / 1000)
  const [speed, setSpeed] = useState(1)
  const sending = msg.local === 'sending'
  const wave = att.wave?.length ? att.wave : null
  const seek = (sec: number) => {
    if (!Number.isFinite(sec)) return
    setPos(sec)
    if (audio.current) audio.current.currentTime = sec
  }

  useEffect(() => () => {
    audio.current?.pause()
    if (playing === audio.current) playing = null
  }, [])

  const toggle = async () => {
    if (sending || busy) return
    let a = audio.current
    if (!a) {
      setBusy(true)
      try {
        a = new Audio(await fileUrl(att.path))
      } catch (e) {
        toast.error(t((e as Error).message))
        setBusy(false)
        return
      }
      setBusy(false)
      audio.current = a
      a.ontimeupdate = () => setPos(a!.currentTime)
      // a recording made in Chrome reports no length of its own; then the saved length is kept
      a.onloadedmetadata = () => { if (Number.isFinite(a!.duration) && a!.duration > 0) setLength(a!.duration) }
      a.playbackRate = speed
      if (pos > 0) a.currentTime = pos
      a.onended = () => { setOn(false); setPos(0) }
      a.onpause = () => setOn(false)
      a.onplay = () => setOn(true)
    }
    if (a.paused) {
      if (playing && playing !== a) playing.pause()
      playing = a
      void a.play().catch(() => toast.error(t('This sound cannot be played on this device.')))
    } else {
      a.pause()
    }
  }

  return (
    <div className="flex items-center gap-2.5 py-1" style={{ width: 'min(300px, 64vw)' }} data-testid="chat-audio">
      {sending ? <UploadRing msg={msg} dark={false} /> : (
        <button
          type="button"
          aria-label={on ? t('Pause') : t('Play')}
          onClick={() => void toggle()}
          className="h-11 w-11 shrink-0 rounded-full bg-[#00a884] text-white flex items-center justify-center disabled:opacity-60"
          disabled={busy}
        >
          {on ? <Pause size={20} fill="currentColor" /> : <Play size={20} className="ml-0.5" fill="currentColor" />}
        </button>
      )}
      <div className="flex-1 min-w-0">
        {wave ? (
          // a voice note: its sound drawn as bars; the played part is darker; tap to jump
          <div
            role="slider"
            tabIndex={0}
            aria-label={t('Position')}
            aria-valuemin={0}
            aria-valuemax={Math.round(length)}
            aria-valuenow={Math.round(pos)}
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect()
              seek(((e.clientX - box.left) / box.width) * length)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight') seek(Math.min(length, pos + 2))
              else if (e.key === 'ArrowLeft') seek(Math.max(0, pos - 2))
            }}
            className="h-7 flex items-center gap-[2px] cursor-pointer"
          >
            {wave.map((v, i) => (
              <span
                key={i}
                className={`flex-1 min-w-[2px] rounded-full ${length > 0 && (i + 0.5) / wave.length <= pos / length ? 'bg-[#00a884]' : 'bg-[#8696a0]/60'}`}
                style={{ height: `${Math.max(10, Math.min(100, v))}%` }}
              />
            ))}
          </div>
        ) : (
          <input
            type="range"
            aria-label={t('Position')}
            min={0}
            max={Math.max(length, 0.1)}
            step={0.05}
            value={Math.min(pos, length || pos)}
            onChange={(e) => seek(Number(e.target.value))}
            className="w-full h-1 accent-[#00a884] cursor-pointer"
          />
        )}
        <div className="text-[11px] text-[#667781] leading-4">{formatDuration((on || pos > 0 ? pos : length) * 1000)}</div>
      </div>
      {on && (
        <button
          type="button"
          aria-label={t('Playback speed {speed}×. Tap to change.', { speed })}
          onClick={() => {
            const next = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1
            setSpeed(next)
            if (audio.current) audio.current.playbackRate = next
          }}
          className="h-6 min-w-9 px-1.5 shrink-0 rounded-full bg-[#667781] text-white text-[11px] font-medium"
        >
          {speed}×
        </button>
      )}
    </div>
  )
}
