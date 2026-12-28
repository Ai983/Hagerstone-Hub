import type { LocalAudioTrack, RemoteTrack, Room } from 'livekit-client'

/**
 * Where a call's sound comes out on a phone: the loudspeaker, or the small speaker at the ear.
 *
 * A web page is not given a simple "speaker on/off" switch. What each phone allows:
 *
 *   Android (Chrome)  The sound follows the MICROPHONE the page uses. Chrome lists the phone's
 *                     microphones as "Speakerphone" and "Headset earpiece": using the first puts
 *                     the call on the loudspeaker, the second at the ear.   (via: 'input')
 *   Browsers that let a page choose the output (and list both)              (via: 'output')
 *   iPhone            No list at all. Safari has one setting, the "audio session type":
 *                     left alone, a call plays on the loudspeaker; set to "play-and-record"
 *                     it plays at the ear.                                   (via: 'session')
 *   A computer        Its own sound settings decide: no button.              (via: null)
 *
 * A call starts on the LOUDSPEAKER (held in front like a video call), because a web page
 * cannot switch the screen off when the phone is at the ear, and a cheek would press the
 * buttons. With a headset connected (wire or Bluetooth) the call starts in the headset.
 */
export type Sound = 'speaker' | 'ear'

export interface Routes {
  via: 'input' | 'output' | 'session' | null
  speaker: string | null
  ear: string | null
  /** a headset (wire or Bluetooth) is connected */
  headset: boolean
}
export const NO_ROUTES: Routes = { via: null, speaker: null, ear: null, headset: false }

interface AudioSessionLike { type: string }
const session = (): AudioSessionLike | null => (navigator as Navigator & { audioSession?: AudioSessionLike }).audioSession ?? null
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const isPhone = () => window.matchMedia('(pointer: coarse)').matches

const isEar = (label: string) => /earpiece|receiver|handset/i.test(label)
const isSpeaker = (label: string) => /speaker/i.test(label) && !isEar(label)
const isHeadset = (label: string) => /headset|headphone|bluetooth|wired|usb|airpods|buds/i.test(label) && !isEar(label)

/** Looks at what this device offers. Call it after the microphone was allowed (only then are the names readable). */
export async function findRoutes(): Promise<Routes> {
  try {
    if (!isPhone() || !navigator.mediaDevices?.enumerateDevices) return NO_ROUTES
    const all = await navigator.mediaDevices.enumerateDevices()
    const ins = all.filter((d) => d.kind === 'audioinput')
    const outs = all.filter((d) => d.kind === 'audiooutput')
    const headset = [...ins, ...outs].some((d) => isHeadset(d.label))

    const inSpeaker = ins.find((d) => isSpeaker(d.label))
    const inEar = ins.find((d) => isEar(d.label))
    if (inSpeaker && inEar) return { via: 'input', speaker: inSpeaker.deviceId, ear: inEar.deviceId, headset }

    const outSpeaker = outs.find((d) => isSpeaker(d.label))
    const outEar = outs.find((d) => isEar(d.label))
    if ('setSinkId' in HTMLMediaElement.prototype && outSpeaker && outEar) {
      return { via: 'output', speaker: outSpeaker.deviceId, ear: outEar.deviceId, headset }
    }
    if (isIOS() && session()) return { via: 'session', speaker: 'auto', ear: 'play-and-record', headset }
    return { ...NO_ROUTES, headset }
  } catch {
    return NO_ROUTES
  }
}

/** Puts the call's sound on the loudspeaker or at the ear. True when the phone took it. */
export async function applySound(routes: Routes, sound: Sound, mic: LocalAudioTrack | null, room: Room | null): Promise<boolean> {
  const id = sound === 'speaker' ? routes.speaker : routes.ear
  if (!id) return false
  try {
    if (routes.via === 'input') {
      if (!mic) return false
      // Try the other microphone on its own first. Only if the phone gives it is the call's
      // microphone moved over, so a phone that refuses can never leave the call without a microphone.
      const probe = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: id } } })
      probe.getTracks().forEach((track) => track.stop())
      const ok = await mic.setDeviceId({ exact: id })
      if (mic.mediaStreamTrack.readyState !== 'live') {
        await mic.restartTrack().catch(() => {})
        return false
      }
      return ok
    }
    if (routes.via === 'output') return room ? await room.switchActiveDevice('audiooutput', id) : false
    if (routes.via === 'session') {
      const s = session()
      if (!s) return false
      s.type = id
      return true
    }
  } catch {
    // the phone refused: the sound stays where it was
  }
  return false
}

/** A headset was connected: hand the call to it (the phone's own choice). */
export async function useHeadset(routes: Routes, mic: LocalAudioTrack | null, room: Room | null): Promise<void> {
  try {
    if (routes.via === 'input') await mic?.setDeviceId('default')
    else if (routes.via === 'output') await room?.switchActiveDevice('audiooutput', 'default')
    else if (routes.via === 'session') {
      const s = session()
      if (s) s.type = 'auto'
    }
  } catch {
    // stays where it was
  }
}

/** After a call: give the phone's sound back as it was (iPhone only; elsewhere nothing was changed for good). */
export function resetSound(routes: Routes): void {
  if (routes.via !== 'session') return
  try {
    const s = session()
    if (s) s.type = 'auto'
  } catch {
    // ignore
  }
}

// ── how good the sound was (sent once when the call ends, to find problems on real phones) ──

export interface Heard {
  /** packets that never arrived, of all packets, in percent */
  lostPct: number | null
  /** sound the phone had to make up because data was late or missing, in percent */
  madeUpPct: number | null
  jitterMs: number | null
}
export const NOT_HEARD: Heard = { lostPct: null, madeUpPct: null, jitterMs: null }

export async function measure(track: RemoteTrack | null): Promise<Heard> {
  try {
    const report = await track?.getRTCStatsReport()
    if (!report) return NOT_HEARD
    let out: Heard = NOT_HEARD
    report.forEach((v: Record<string, unknown>) => {
      if (v.type !== 'inbound-rtp' || (v.kind ?? v.mediaType) !== 'audio') return
      const num = (k: string) => (typeof v[k] === 'number' ? (v[k] as number) : null)
      const lost = num('packetsLost')
      const got = num('packetsReceived')
      const made = num('concealedSamples')
      const samples = num('totalSamplesReceived')
      const jitter = num('jitter')
      out = {
        lostPct: lost != null && got != null && lost + got > 0 ? Math.round((1000 * lost) / (lost + got)) / 10 : null,
        madeUpPct: made != null && samples ? Math.round((1000 * made) / samples) / 10 : null,
        jitterMs: jitter != null ? Math.round(jitter * 1000) : null,
      }
    })
    return out
  } catch {
    return NOT_HEARD
  }
}

/** One line about this device, for the end-of-call report. */
export function deviceLine(routes: Routes): string {
  const kind = isIOS() ? 'ios' : /Android/.test(navigator.userAgent) ? 'android' : 'computer'
  const app = window.matchMedia('(display-mode: standalone)').matches ? 'app' : 'tab'
  return `${kind} ${app} switch=${routes.via ?? 'none'} headset=${routes.headset ? 'yes' : 'no'}`
}
