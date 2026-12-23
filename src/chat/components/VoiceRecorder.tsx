import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { SendHorizontal, Trash2 } from 'lucide-react'
import { formatDuration, prepareVoice, voiceFormat, type Prepared } from '../lib/media'
import { t } from '../i18n'

const MAX_MS = 10 * 60 * 1000
const MIN_MS = 700
const LIVE_BARS = 44

/**
 * Takes the place of the message box while a voice note is being recorded:
 * a bin to throw it away, the running time, the live sound level, and send.
 * Recording starts as soon as it appears.
 */
export function VoiceRecorder({ conversationId, onCancel, onDone }: {
  conversationId: string
  onCancel: () => void
  onDone: (voice: Prepared) => void
}) {
  const [ms, setMs] = useState(0)
  const [live, setLive] = useState<number[]>([])
  const [state, setState] = useState<'starting' | 'recording' | 'full'>('starting')
  const session = useRef<{
    recorder: MediaRecorder
    format: { mime: string; ext: string }
    chunks: Blob[]
    levels: number[]
    startedAt: number
    stoppedAt: number | null
    stop: () => void
  } | null>(null)
  const finish = useRef<'send' | 'cancel' | null>(null)
  const done = useRef({ onCancel, onDone })
  useEffect(() => { done.current = { onCancel, onDone } })

  useEffect(() => {
    let alive = true
    let stream: MediaStream | null = null
    let audioCtx: AudioContext | null = null
    let tick: ReturnType<typeof setInterval> | null = null
    const release = () => {
      if (tick) clearInterval(tick)
      stream?.getTracks().forEach((tr) => tr.stop())
      void audioCtx?.close().catch(() => {})
    }

    const format = voiceFormat()
    if (!format || !navigator.mediaDevices?.getUserMedia) {
      toast.error(t('This browser cannot record voice messages.'))
      done.current.onCancel()
      return
    }

    void navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then((s) => {
      stream = s
      if (!alive) { release(); return }
      const recorder = new MediaRecorder(s, { mimeType: format.mime, audioBitsPerSecond: 32_000 })
      const chunks: Blob[] = []
      const levels: number[] = []
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
      recorder.onstop = () => {
        const cur = session.current
        release()
        if (!cur || finish.current !== 'send') return
        const length = (cur.stoppedAt ?? Date.now()) - cur.startedAt
        if (length < MIN_MS || chunks.length === 0) {
          toast.message(t('That was too short. Tap the microphone, speak, then tap send.'))
          done.current.onCancel()
          return
        }
        done.current.onDone(prepareVoice(new Blob(chunks, { type: format.mime.split(';')[0] }), format, length, levels, conversationId))
      }

      // loudness, ten times a second, for the moving bars and the saved waveform
      audioCtx = new AudioContext()
      const analyser = audioCtx.createAnalyser()
      analyser.fftSize = 512
      audioCtx.createMediaStreamSource(s).connect(analyser)
      const buf = new Uint8Array(analyser.fftSize)

      const cur = {
        recorder, format, chunks, levels, startedAt: Date.now(), stoppedAt: null as number | null,
        stop: () => { if (recorder.state !== 'inactive') recorder.stop() },
      }
      session.current = cur
      recorder.start(500)
      setState('recording')
      tick = setInterval(() => {
        const elapsed = Date.now() - cur.startedAt
        analyser.getByteTimeDomainData(buf)
        let sum = 0
        for (const v of buf) sum += (v - 128) * (v - 128)
        const level = Math.min(1, Math.sqrt(sum / buf.length) / 50)
        levels.push(level)
        setLive(levels.slice(-LIVE_BARS))
        setMs(elapsed)
        if (elapsed >= MAX_MS && cur.stoppedAt == null) {
          cur.stoppedAt = Date.now()
          if (tick) clearInterval(tick)
          recorder.pause()
          setState('full')
          toast.message(t('That is the longest a voice message can be. Send it or delete it.'))
        }
      }, 100)
    }, (e: unknown) => {
      if (!alive) return
      const name = (e as { name?: string })?.name
      toast.error(name === 'NotAllowedError' || name === 'SecurityError'
        ? t('The microphone is blocked. Allow it for this site in the browser settings (the lock icon beside the address), then try again.')
        : t('No microphone was found on this device.'))
      done.current.onCancel()
    })

    return () => {
      alive = false
      const cur = session.current
      session.current = null
      if (cur && cur.recorder.state !== 'inactive') {
        if (!finish.current) finish.current = 'cancel'
        cur.recorder.stop() // onstop releases the microphone
      } else {
        release()
      }
    }
  }, [conversationId])

  const end = (how: 'send' | 'cancel') => {
    const cur = session.current
    finish.current = how
    if (!cur) { onCancel(); return }
    if (cur.stoppedAt == null) cur.stoppedAt = Date.now()
    cur.stop()
    if (how === 'cancel') onCancel()
  }

  return (
    <div className="flex items-center gap-2 bg-[#f0f2f5] px-2 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]" role="group" aria-label={t('Recording a voice message')}>
      <button type="button" aria-label={t('Delete recording')} title={t('Delete')} onClick={() => end('cancel')} className="h-[42px] w-[42px] shrink-0 rounded-full flex items-center justify-center text-[#54656f] hover:bg-black/5">
        <Trash2 size={21} />
      </button>
      <div className="flex-1 min-w-0 h-[42px] rounded-3xl bg-white px-4 flex items-center gap-3">
        <span className={`h-2.5 w-2.5 rounded-full bg-red-500 shrink-0 ${state === 'recording' ? 'animate-pulse' : ''}`} />
        <span className="text-[15px] tabular-nums text-[#111b21] shrink-0" aria-live="off">{formatDuration(ms)}</span>
        <div className="flex-1 min-w-0 h-7 flex items-center justify-end gap-[2px] overflow-hidden" aria-hidden>
          {state === 'starting' ? <span className="text-[13px] text-[#667781] mr-auto">{t('Starting the microphone…')}</span> : live.map((v, i) => (
            <span key={i} className="w-[3px] shrink-0 rounded-full bg-[#8696a0]" style={{ height: `${Math.max(12, Math.round(v * 100))}%` }} />
          ))}
        </div>
      </div>
      <button
        type="button"
        aria-label={t('Send voice message')}
        disabled={state === 'starting'}
        onClick={() => end('send')}
        className="h-[42px] w-[42px] shrink-0 rounded-full bg-[#00a884] text-white flex items-center justify-center disabled:opacity-40 active:scale-95 transition"
      >
        <SendHorizontal size={20} />
      </button>
    </div>
  )
}
