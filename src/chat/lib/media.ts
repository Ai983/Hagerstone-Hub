import { useEffect, useState, useSyncExternalStore } from 'react'
import { supabase } from '../../lib/supabase'
import { ChatError } from './api'
import { t } from '../i18n'
import type { Attachment, MessageKind } from '../types'

/**
 * Photos, videos and documents.
 *
 * Files live in the private bucket "chat-media" under
 *   <conversation id>/<message id>/<file name>
 * The server decides who may upload and who may open a file
 * (supabase/sql/chat_05_media.sql); this file only prepares, uploads and shows them.
 */
export const BUCKET = 'chat-media'

/** Photos are shrunk on the device before upload: fast on mobile data, small on the server. */
const PHOTO_MAX_SIDE = 1600
const PHOTO_QUALITY = 0.82
const KEEP_AS_IS_BYTES = 350 * 1024
const THUMB_SIDE = 28

export type MediaKind = Extract<MessageKind, 'image' | 'video' | 'file' | 'audio'>

/** One file, ready to be sent as one message. */
export interface Prepared {
  /** The id of the message that will carry this file (it is part of the file's path). */
  messageId: string
  kind: MediaKind
  blob: Blob
  /** Shown on this device straight away, before the upload has finished. */
  localUrl: string
  attachment: Attachment
}

// ── checks ───────────────────────────────────────────────────────────────────

export function extensionOf(name: string): string {
  const m = /\.([^.\\/]+)$/.exec(name)
  return m ? m[1].toLowerCase() : ''
}

/** Returns why this file cannot be sent, or null when it is fine. */
export function refusal(file: { name: string; size: number }, maxMb: number, blocked: string[]): string | null {
  if (file.size === 0) return t('"{name}" is empty.', { name: file.name })
  if (blocked.includes(extensionOf(file.name))) return t('"{name}" cannot be sent: .{ext} files are not allowed.', { name: file.name, ext: extensionOf(file.name) })
  if (file.size > maxMb * 1024 * 1024) return t('"{name}" is {size}. The limit is {max} MB.', { name: file.name, size: formatBytes(file.size), max: maxMb })
  return null
}

export function formatBytes(n: number | null | undefined): string {
  if (!n) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

export function formatDuration(ms: number | null | undefined): string {
  const s = Math.max(0, Math.round((ms ?? 0) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** A file name that is safe inside a storage path. The real name is kept separately for display. */
export function safeName(name: string): string {
  const ext = extensionOf(name).replace(/[^a-z0-9]/g, '').slice(0, 8)
  const base = name.replace(/\.[^.\\/]+$/, '').normalize('NFKD').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60)
  return (base || 'file') + (ext ? '.' + ext : '')
}

function kindOf(file: File): MediaKind {
  const t = file.type
  if (t.startsWith('image/') && t !== 'image/svg+xml') return 'image'
  if (t.startsWith('video/')) return 'video'
  if (t.startsWith('audio/')) return 'audio'
  return 'file'
}

// ── preparing a file ─────────────────────────────────────────────────────────

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality))
}

function draw(source: CanvasImageSource, sw: number, sh: number, maxSide: number): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(sw, sh))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(sw * scale))
  canvas.height = Math.max(1, Math.round(sh * scale))
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#ffffff' // a see-through PNG becomes white, not black, as a JPEG
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
  return canvas
}

/** The tiny blurred picture shown while the real one loads. About 1 KB. */
function thumbOf(source: CanvasImageSource, sw: number, sh: number): string | null {
  try {
    return draw(source, sw, sh, THUMB_SIDE).toDataURL('image/jpeg', 0.5)
  } catch {
    return null
  }
}

async function preparePhoto(file: File): Promise<{ blob: Blob; w: number; h: number; thumb: string | null; mime: string } | null> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    return null // a format this browser cannot draw (for example HEIC on Android): send it as a document
  }
  try {
    const { width: w, height: h } = bitmap
    const thumb = thumbOf(bitmap, w, h)
    const small = Math.max(w, h) <= PHOTO_MAX_SIDE && file.size <= KEEP_AS_IS_BYTES
    if (small || file.type === 'image/gif') return { blob: file, w, h, thumb, mime: file.type }
    const canvas = draw(bitmap, w, h, PHOTO_MAX_SIDE)
    const blob = await canvasBlob(canvas, 'image/jpeg', PHOTO_QUALITY)
    if (!blob || blob.size >= file.size) return { blob: file, w, h, thumb, mime: file.type }
    return { blob, w: canvas.width, h: canvas.height, thumb, mime: 'image/jpeg' }
  } finally {
    bitmap.close()
  }
}

const AVATAR_SIDE = 320

/** A square 320 px JPEG cut from the middle of a picture, for a profile or group photo. Null when the browser cannot draw the file. */
export async function prepareAvatar(file: File): Promise<Blob | null> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    return null
  }
  try {
    const side = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = AVATAR_SIDE
    canvas.height = AVATAR_SIDE
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, AVATAR_SIDE, AVATAR_SIDE)
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, AVATAR_SIDE, AVATAR_SIDE)
    return await canvasBlob(canvas, 'image/jpeg', 0.85)
  } finally {
    bitmap.close()
  }
}

/** Stores a profile or group photo. The server decides whether this person may put a file at that path. */
export async function uploadAvatar(path: string, blob: Blob): Promise<void> {
  const { error } = await supabase.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: false, cacheControl: '31536000' })
  if (error) throw new ChatError('The photo could not be saved. Try again.', undefined, false)
  rememberLocal(path, blob)
}

/** Size, length and a first-frame preview of a video. Any of them may be missing. */
function probeVideo(url: string): Promise<{ w: number | null; h: number | null; ms: number | null; thumb: string | null }> {
  return new Promise((resolve) => {
    const video = document.createElement('video')
    const none = { w: null, h: null, ms: null, thumb: null }
    let settled = false
    const finish = (v: typeof none | { w: number; h: number; ms: number | null; thumb: string | null }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      video.removeAttribute('src')
      video.load()
      resolve(v)
    }
    const timer = setTimeout(() => finish(none), 6000)
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.onerror = () => finish(none)
    video.onloadeddata = () => {
      // go a little way in: the very first frame is often black
      try { video.currentTime = Math.min(0.5, (video.duration || 1) / 2) } catch { /* use what is shown */ }
    }
    video.onseeked = () => {
      const w = video.videoWidth
      const h = video.videoHeight
      const ms = Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : null
      finish({ w, h, ms, thumb: w && h ? thumbOf(video, w, h) : null })
    }
    video.src = url
  })
}

/** Get one file ready: shrink a photo, measure a video, build the details that travel with the message. */
export async function prepareFile(file: File, conversationId: string, messageId: string, asDocument = false): Promise<Prepared> {
  let kind: MediaKind = asDocument ? 'file' : kindOf(file)
  let blob: Blob = file
  let mime = file.type || 'application/octet-stream'
  let w: number | null = null
  let h: number | null = null
  let ms: number | null = null
  let thumb: string | null = null
  let name = file.name || 'file'

  if (kind === 'image') {
    const p = await preparePhoto(file)
    if (!p) kind = 'file'
    else {
      ({ blob, w, h, thumb, mime } = p)
      if (mime === 'image/jpeg' && !/\.jpe?g$/i.test(name)) name = name.replace(/\.[^.]+$/, '') + '.jpg'
    }
  }
  const localUrl = URL.createObjectURL(blob)
  if (kind === 'video') ({ w, h, ms, thumb } = await probeVideo(localUrl))

  const path = `${conversationId}/${messageId}/${safeName(name)}`
  localUrls.set(path, localUrl)
  return { messageId, kind, blob, localUrl, attachment: { path, name, mime, size: blob.size, w, h, ms, thumb, wave: null } }
}

// ── voice notes ──────────────────────────────────────────────────────────────

/**
 * The recording format this browser can make. MP4/AAC is preferred because every
 * phone can play it (older iPhones cannot play WebM); WebM/Opus is the fallback.
 */
export function voiceFormat(): { mime: string; ext: string } | null {
  if (typeof MediaRecorder === 'undefined') return null
  const options = [
    { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
    { mime: 'audio/mp4', ext: 'm4a' },
    { mime: 'audio/webm;codecs=opus', ext: 'webm' },
    { mime: 'audio/webm', ext: 'webm' },
    { mime: 'audio/ogg;codecs=opus', ext: 'ogg' },
  ]
  return options.find((o) => MediaRecorder.isTypeSupported(o.mime)) ?? null
}

/** Squeeze the loudness samples of a recording into a fixed number of bars (0–100). */
export function toWaveform(levels: number[], bars = 48): number[] {
  if (levels.length === 0) return []
  const out: number[] = []
  for (let i = 0; i < bars; i++) {
    const from = Math.floor((i * levels.length) / bars)
    const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / bars))
    let peak = 0
    for (let k = from; k < to && k < levels.length; k++) peak = Math.max(peak, levels[k])
    out.push(peak)
  }
  const top = Math.max(...out, 0.05)
  return out.map((v) => Math.max(6, Math.round((v / top) * 100)))
}

export function prepareVoice(blob: Blob, format: { mime: string; ext: string }, ms: number, levels: number[], conversationId: string): Prepared {
  const messageId = crypto.randomUUID()
  const path = `${conversationId}/${messageId}/voice.${format.ext}`
  const localUrl = URL.createObjectURL(blob)
  localUrls.set(path, localUrl)
  return {
    messageId, kind: 'audio', blob, localUrl,
    attachment: {
      path, name: `Voice message.${format.ext}`, mime: format.mime.split(';')[0], size: blob.size,
      w: null, h: null, ms, thumb: null, wave: toWaveform(levels),
    },
  }
}

// ── uploading ────────────────────────────────────────────────────────────────

const progress = new Map<string, number>()
const progressListeners = new Set<() => void>()
const aborts = new Map<string, AbortController>()

function setProgress(messageId: string, value: number | null) {
  if (value == null) progress.delete(messageId)
  else progress.set(messageId, value)
  progressListeners.forEach((l) => l())
}

/** 0..1 while this message's file is uploading, otherwise null. */
export function useUploadProgress(messageId: string): number | null {
  return useSyncExternalStore(
    (l) => { progressListeners.add(l); return () => { progressListeners.delete(l) } },
    () => progress.get(messageId) ?? null,
  )
}

export function abortUpload(messageId: string): void {
  aborts.get(messageId)?.abort()
}

/**
 * Upload one file. Resolves when the server has it. Throws a ChatError:
 * permanent when the server refused it, not permanent on network trouble.
 * A file that is already there (an earlier try got through) counts as done.
 */
export async function uploadFile(messageId: string, path: string, blob: Blob, mime: string): Promise<void> {
  const { data } = await supabase.auth.getSession()
  const token = data.session?.access_token
  if (!token) throw new ChatError('No connection. Will try again.', undefined, false)
  const ctrl = new AbortController()
  aborts.set(messageId, ctrl)
  setProgress(messageId, 0)
  try {
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `${import.meta.env.VITE_SUPABASE_URL}/storage/v1/object/${BUCKET}/${path}`)
      xhr.setRequestHeader('Authorization', `Bearer ${token}`)
      xhr.setRequestHeader('apikey', import.meta.env.VITE_SUPABASE_ANON_KEY)
      xhr.setRequestHeader('Content-Type', mime || 'application/octet-stream')
      xhr.setRequestHeader('cache-control', 'max-age=31536000')
      xhr.setRequestHeader('x-upsert', 'false')
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) setProgress(messageId, Math.min(0.99, e.loaded / e.total))
      }
      xhr.onerror = () => reject(new ChatError('No connection. Will try again.', undefined, false))
      xhr.ontimeout = xhr.onerror
      xhr.onabort = () => reject(new ChatError('Cancelled', 'ABORT', true))
      xhr.onload = () => {
        const body = xhr.responseText || ''
        if (xhr.status >= 200 && xhr.status < 300) return resolve()
        if (xhr.status === 409 || /Duplicate|already exists/i.test(body)) return resolve()
        if (xhr.status === 413 || /exceeded the maximum allowed size/i.test(body)) {
          return reject(new ChatError('The file is too big to send.', '22023', true))
        }
        if (xhr.status === 401 || xhr.status >= 500 || xhr.status === 429) {
          return reject(new ChatError('No connection. Will try again.', undefined, false))
        }
        reject(new ChatError('You cannot send this file here.', '42501', true))
      }
      ctrl.signal.addEventListener('abort', () => xhr.abort())
      xhr.send(blob)
    })
  } finally {
    aborts.delete(messageId)
    setProgress(messageId, null)
  }
}

// ── opening ──────────────────────────────────────────────────────────────────

/** Files sent from this device in this session: shown from memory, no download needed. */
const localUrls = new Map<string, string>()
const signed = new Map<string, { url: string; until: number }>()
const asking = new Map<string, Promise<string>>()
const LINK_SECONDS = 3600

export function rememberLocal(path: string, blob: Blob): void {
  if (!localUrls.has(path)) localUrls.set(path, URL.createObjectURL(blob))
}

/** A file that was got ready but never sent (the person closed the preview). */
export function forgetLocal(path: string): void {
  const url = localUrls.get(path)
  if (url) URL.revokeObjectURL(url)
  localUrls.delete(path)
}

function known(path: string): string | null {
  const local = localUrls.get(path)
  if (local) return local
  const s = signed.get(path)
  return s && s.until > Date.now() ? s.url : null
}

/** A link that opens the file. Private files get a link that works for one hour. */
export function fileUrl(path: string): Promise<string> {
  const have = known(path)
  if (have) return Promise.resolve(have)
  let p = asking.get(path)
  if (!p) {
    p = supabase.storage.from(BUCKET).createSignedUrl(path, LINK_SECONDS).then(({ data, error }) => {
      asking.delete(path)
      if (error || !data?.signedUrl) throw new Error('This file cannot be opened.')
      signed.set(path, { url: data.signedUrl, until: Date.now() + (LINK_SECONDS - 300) * 1000 })
      return data.signedUrl
    }, (e) => { asking.delete(path); throw e })
    asking.set(path, p)
  }
  return p
}

/** The link for a file, loaded when `wanted` becomes true. `failed` when it cannot be opened. */
export function useFileUrl(path: string, wanted = true): { url: string | null; failed: boolean } {
  const [got, setGot] = useState<{ path: string; url: string | null; failed: boolean }>({ path, url: known(path), failed: false })
  const current = got.path === path ? got : { path, url: known(path), failed: false }
  if (current !== got) setGot(current)
  useEffect(() => {
    if (!wanted || current.url || current.failed) return
    let alive = true
    fileUrl(path).then(
      (url) => { if (alive) setGot({ path, url, failed: false }) },
      () => { if (alive) setGot({ path, url: null, failed: true }) },
    )
    return () => { alive = false }
  }, [path, wanted, current.url, current.failed])
  return { url: current.url, failed: current.failed }
}

/** Save a file to the device under its real name. */
export async function downloadFile(a: Attachment): Promise<void> {
  const local = localUrls.get(a.path)
  let url = local
  if (!url) {
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(a.path, 300, { download: a.name || true })
    if (error || !data?.signedUrl) throw new Error('This file cannot be opened.')
    url = data.signedUrl
  }
  const link = document.createElement('a')
  link.href = url
  link.download = a.name || 'file'
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

/** Forget everything on sign-out, so the next person on this computer starts clean. */
export function resetMedia(): void {
  for (const url of localUrls.values()) URL.revokeObjectURL(url)
  localUrls.clear()
  signed.clear()
  asking.clear()
  for (const c of aborts.values()) c.abort()
  aborts.clear()
  progress.clear()
}
