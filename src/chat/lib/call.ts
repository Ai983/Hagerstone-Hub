import { useSyncExternalStore } from 'react'
import type { LocalAudioTrack, RemoteTrack, Room } from 'livekit-client'
import { toast } from 'sonner'
import { api } from './api'
import { NO_ROUTES, NOT_HEARD, applySound, deviceLine, findRoutes, measure, resetSound, useHeadset, type Heard, type Routes } from './callAudio'
import { clearNotifications } from './push'
import { endTone, ringIncoming, ringOutgoing, stopTones, unlockTones } from './tones'
import { t } from '../i18n'
import type { Call } from '../types'

/**
 * Voice calls on this device.
 *
 * The server decides everything about a call (who may call whom, ringing,
 * answered, ended): see supabase/sql/chat_12_calls.sql. This file is only this
 * device's part: ring, ask for the microphone, join the call's room on our
 * LiveKit server, play the other person's voice, hang up.
 *
 * The LiveKit code is big, so it is downloaded only when a call starts or rings.
 *
 * Phases on this device:
 *   idle        nothing
 *   outgoing    I am calling, the other phone rings
 *   incoming    somebody is calling me
 *   connecting  I pressed Accept, joining
 *   active      talking
 *   over        just ended; a short note stays on screen ("No answer") for a moment
 */
export type CallPhase = 'idle' | 'outgoing' | 'incoming' | 'connecting' | 'active' | 'over'

export interface CallState {
  /** calls are switched on at the server */
  enabled: boolean
  phase: CallPhase
  call: Call | null
  /** the chat the call belongs to and the other person (known before the server answers) */
  conversationId: string | null
  otherId: string | null
  muted: boolean
  /** shown as a small bar so the person can keep using the Hub */
  minimised: boolean
  /** when talking started on this device (ms since 1970), for the timer */
  since: number | null
  /** the other person's voice is arriving */
  connected: boolean
  /** the network dropped and the call is being picked up again */
  reconnecting: boolean
  /** why the call ended, shown for a moment */
  note: string | null
  /** the sound is on the phone's loudspeaker (off = at the ear, or in a headset) */
  speaker: boolean
  /** this phone can switch between loudspeaker and ear: show the Speaker button */
  canSpeaker: boolean
  /** the browser is holding the sound back until the person taps (shown as a "Turn sound on" button) */
  soundBlocked: boolean
  /** the network is too weak for clear sound right now */
  weak: boolean
  /** the other person has switched their microphone off */
  otherMuted: boolean
}

const IDLE: CallState = {
  enabled: false, phase: 'idle', call: null, conversationId: null, otherId: null, muted: false,
  minimised: false, since: null, connected: false, reconnecting: false, note: null,
  speaker: false, canSpeaker: false, soundBlocked: false, weak: false, otherMuted: false,
}

let state: CallState = IDLE
const listeners = new Set<() => void>()
function set(patch: Partial<CallState>) {
  state = { ...state, ...patch }
  listeners.forEach((l) => l())
}
export function useCall<T>(selector: (s: CallState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => { listeners.delete(l) }
    },
    () => selector(state),
  )
}
export function getCallState(): CallState {
  return state
}

// ── this device's hold on the call ───────────────────────────────────────────
let me: string | null = null
let room: Room | null = null
let mic: LocalAudioTrack | null = null
let speakers: HTMLMediaElement[] = []
/** how this phone switches between loudspeaker and ear (see callAudio.ts) */
let routes: Routes = NO_ROUTES
/** the other person's voice, for measuring how well it arrives */
let heardTrack: RemoteTrack | null = null
let heard: Heard = NOT_HEARD
let heardTimer: ReturnType<typeof setInterval> | null = null
/** things worth knowing afterwards: was the sound held back, how often was the network weak */
let trouble = { blocked: false, weak: 0, reconnects: 0 }
/** Keeps a phone's screen from switching off in the middle of a call (where the browser supports it). */
let wake: WakeLockSentinel | null = null
let ringTimer: ReturnType<typeof setTimeout> | null = null
let pingTimer: ReturnType<typeof setInterval> | null = null
let overTimer: ReturnType<typeof setTimeout> | null = null
/** Bumped whenever this device lets go of a call, so late answers from an older call are dropped. */
let turn = 0

function clearTimers() {
  if (ringTimer) clearTimeout(ringTimer)
  ringTimer = null
  if (pingTimer) clearInterval(pingTimer)
  pingTimer = null
  if (heardTimer) clearInterval(heardTimer)
  heardTimer = null
}

/**
 * One line to the server when a call that connected ends: which phone, where the sound went
 * and how well the voice arrived. No voice is recorded, only these numbers. It lets a sound
 * problem on somebody's phone be found afterwards (Health tab data, kind "info_call").
 */
function reportCall() {
  if (!state.connected || !state.since) return
  const seconds = Math.round((Date.now() - state.since) / 1000)
  if (seconds < 3) return
  const n = (v: number | null, unit: string) => (v == null ? '?' : `${v}${unit}`)
  void api.reportError('info_call', [
    deviceLine(routes),
    `sound=${state.speaker ? 'speaker' : routes.headset ? 'headset' : routes.via ? 'ear' : 'own'}`,
    `secs=${seconds}`,
    `lost=${n(heard.lostPct, '%')}`,
    `made-up=${n(heard.madeUpPct, '%')}`,
    `jitter=${n(heard.jitterMs, 'ms')}`,
    `held-back=${trouble.blocked ? 'yes' : 'no'}`,
    `weak=${trouble.weak}`,
    `reconnects=${trouble.reconnects}`,
  ].join(' ')).catch(() => {})
}

function onDevices() {
  void (async () => {
    if (!mic || state.phase === 'idle' || state.phase === 'over') return
    const before = routes
    const next = await findRoutes()
    if (!mic) return
    routes = next
    if (next.headset && !before.headset) {
      await useHeadset(next, mic, room) // a headset was just connected: the call moves into it
      set({ speaker: false, canSpeaker: next.via !== null })
    } else if (!next.headset && before.headset) {
      const ok = await applySound(next, 'speaker', mic, room) // headset taken off: back to the loudspeaker
      set({ speaker: ok, canSpeaker: next.via !== null })
    } else if ((next.via !== null) !== state.canSpeaker) {
      set({ canSpeaker: next.via !== null })
    }
  })()
}

function releaseMedia() {
  navigator.mediaDevices?.removeEventListener?.('devicechange', onDevices)
  resetSound(routes)
  routes = NO_ROUTES
  heardTrack = null
  heard = NOT_HEARD
  trouble = { blocked: false, weak: 0, reconnects: 0 }
  const r = room
  room = null
  if (r) void r.disconnect().catch(() => {})
  mic?.stop()
  mic = null
  void wake?.release().catch(() => {})
  wake = null
  for (const el of speakers) {
    el.pause()
    el.remove()
  }
  speakers = []
}

/** This device lets go of the call. `note` stays on screen for a moment; without one the screen closes at once. */
function finish(note: string | null, withTone = true) {
  turn++
  reportCall()
  clearTimers()
  stopTones()
  releaseMedia()
  if (withTone) endTone()
  if (overTimer) clearTimeout(overTimer)
  overTimer = null
  if (!note) {
    set({ ...IDLE, enabled: state.enabled })
    return
  }
  set({ phase: 'over', note, minimised: false, connected: false, reconnecting: false, soundBlocked: false, weak: false, otherMuted: false, canSpeaker: false })
  const mine = turn
  overTimer = setTimeout(() => {
    if (turn === mine && state.phase === 'over') set({ ...IDLE, enabled: state.enabled })
  }, 2500)
}

/** What to tell the person when the server says the call is over. */
function noteFor(c: Call): string | null {
  const iCalled = c.caller_id === me
  if (c.outcome === 'busy') return iCalled ? t('On another call') : null
  if (c.outcome === 'declined') return iCalled ? t('Call declined') : null
  if (c.outcome === 'missed') return iCalled ? t('No answer') : null
  return t('Call ended')
}

function startPinging(id: string) {
  if (pingTimer) clearInterval(pingTimer)
  const mine = turn
  pingTimer = setInterval(() => {
    void api.callPing(id).then((c) => {
      // the "it ended" message never reached this device: catch up
      if (turn === mine && state.call?.id === id && c.status === 'ended') finish(noteFor(c))
    }).catch(() => {})
  }, 20_000)
}

async function openMic(): Promise<boolean> {
  try {
    const { createLocalAudioTrack } = await import('livekit-client')
    mic = await createLocalAudioTrack({ echoCancellation: true, noiseSuppression: true, autoGainControl: true })
  } catch {
    mic = null
    return false
  }
  // Where the sound comes out. A phone call starts on the loudspeaker, or in a headset if one is connected.
  // (Never fails the call: a phone that offers no switch simply keeps its own choice.)
  try {
    routes = await findRoutes()
    const track = mic
    if (!track) return true
    const loud = routes.via !== null && !routes.headset
    // 'output' needs the room, so that one is applied after joining (see join)
    const ok = loud && routes.via !== 'output' ? await applySound(routes, 'speaker', track, null) : loud
    set({ canSpeaker: routes.via !== null, speaker: ok })
    navigator.mediaDevices?.addEventListener?.('devicechange', onDevices)
  } catch {
    routes = NO_ROUTES
  }
  return true
}

/** Joins the call's room, sends the microphone and plays what arrives. */
async function join(url: string, token: string, mine: number): Promise<void> {
  const { ConnectionQuality, Room, RoomEvent, Track } = await import('livekit-client')
  if (turn !== mine) return
  // Plain <audio> playback (no Web Audio mixing): that is what phones play loudest and most reliably.
  const r = new Room({
    webAudioMix: false,
    audioCaptureDefaults: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    publishDefaults: { dtx: true, red: true },
  })
  room = r
  const myCall = () => turn === mine && room === r
  r.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
    if (!myCall() || track.kind !== Track.Kind.Audio) return
    const el = track.attach()
    el.setAttribute('data-call-audio', '')
    el.setAttribute('playsinline', '')
    el.autoplay = true
    el.volume = 1
    el.style.display = 'none'
    document.body.appendChild(el)
    speakers.push(el)
    heardTrack = track
    set({ connected: true, otherMuted: track.isMuted })
    // A browser may hold the sound back until the person taps: try at once, and show a button if it stays silent.
    void el.play().catch(() => {})
    void r.startAudio().catch(() => {})
    if (heardTimer) clearInterval(heardTimer)
    heardTimer = setInterval(() => {
      void measure(heardTrack).then((h) => {
        if (myCall() && h.lostPct != null) heard = h
      })
    }, 5000)
  })
  r.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
    if (heardTrack === track) heardTrack = null
    for (const el of track.detach()) {
      el.remove()
      speakers = speakers.filter((x) => x !== el)
    }
  })
  r.on(RoomEvent.AudioPlaybackStatusChanged, () => {
    if (!myCall()) return
    const blocked = !r.canPlaybackAudio
    if (blocked) trouble.blocked = true
    set({ soundBlocked: blocked })
  })
  r.on(RoomEvent.ConnectionQualityChanged, (quality) => {
    if (!myCall()) return
    const weak = quality === ConnectionQuality.Poor || quality === ConnectionQuality.Lost
    if (weak && !state.weak) trouble.weak++
    // either side being weak makes the call sound bad; the other side recovering does not clear this side
    const anyWeak = [r.localParticipant, ...r.remoteParticipants.values()]
      .some((p) => p.connectionQuality === ConnectionQuality.Poor || p.connectionQuality === ConnectionQuality.Lost)
    set({ weak: weak || anyWeak })
  })
  r.on(RoomEvent.TrackMuted, (_pub, participant) => { if (myCall() && participant !== r.localParticipant) set({ otherMuted: true }) })
  r.on(RoomEvent.TrackUnmuted, (_pub, participant) => { if (myCall() && participant !== r.localParticipant) set({ otherMuted: false }) })
  r.on(RoomEvent.Reconnecting, () => {
    if (!myCall()) return
    trouble.reconnects++
    set({ reconnecting: true })
  })
  r.on(RoomEvent.Reconnected, () => { if (myCall()) set({ reconnecting: false }) })
  // The other person's device left the room (hung up, closed the page, lost the network for good).
  r.on(RoomEvent.ParticipantDisconnected, () => {
    if (!myCall()) return
    const id = state.call?.id
    if (id) void api.callEnd(id).catch(() => {})
    finish(t('Call ended'))
  })
  // This device lost the room and could not get back.
  r.on(RoomEvent.Disconnected, () => {
    if (!myCall()) return
    const id = state.call?.id
    if (id) void api.callEnd(id).catch(() => {})
    finish(t('The call was cut off'))
  })
  await r.connect(url, token)
  if (!myCall()) {
    void r.disconnect().catch(() => {})
    return
  }
  if (mic) {
    await r.localParticipant.publishTrack(mic)
    if (state.muted) await mic.mute()
  }
  void r.startAudio().catch(() => {})
  if (!r.canPlaybackAudio) set({ soundBlocked: true })
  // a phone that switches by choosing the output needs the room for it
  if (routes.via === 'output' && state.speaker) void applySound(routes, 'speaker', mic, r).then((ok) => { if (myCall() && !ok) set({ speaker: false }) })
  try {
    const lock = await navigator.wakeLock?.request('screen')
    if (lock && myCall()) wake = lock
    else void lock?.release().catch(() => {})
  } catch {
    // not supported, or the page is not on screen: the call works without it
  }
}

// ── called by the chat store ─────────────────────────────────────────────────

export function startCalls(employeeId: string): void {
  me = employeeId
  window.addEventListener('pointerdown', unlockTones, { once: true })
  void syncCalls()
}

export function stopCalls(): void {
  const id = state.call?.id
  if (id && state.phase !== 'idle' && state.phase !== 'over' && state.phase !== 'incoming') void api.callEnd(id).catch(() => {})
  finish(null, false)
  me = null
  set(IDLE)
}

/** Asks the server what is going on. Runs when chat starts and whenever the live connection comes back. */
export async function syncCalls(): Promise<void> {
  if (!me) return
  try {
    const s = await api.callSync()
    if (!me) return
    if (s.enabled !== state.enabled) set({ enabled: s.enabled })
    for (const c of s.calls) onCallEvent(c)
    // A call this device is on that the server no longer lists has ended meanwhile.
    const mine = state.call
    if (mine && state.phase !== 'over' && state.phase !== 'idle' && !s.calls.some((c) => c.id === mine.id)) {
      const c = await api.callPing(mine.id)
      if (state.call?.id === c.id && c.status === 'ended') finish(state.phase === 'incoming' ? null : noteFor(c))
    }
  } catch {
    // no connection: the next sync or live message will catch up
  }
}

/** A call of mine changed on the server (live message), or was found by syncCalls. */
export function onCallEvent(c: Call): void {
  if (!me || !c?.id) return
  const shown = state.call
  if (shown && shown.id === c.id && state.phase !== 'over' && state.phase !== 'idle') {
    if (c.status === 'ended') {
      // A call that stops ringing here (the caller gave up, or I declined on another device) just goes away;
      // the chat gets its "Missed voice call" line by itself.
      finish(state.phase === 'incoming' ? null : noteFor(c), state.phase !== 'incoming')
    } else if (c.status === 'active') {
      if (state.phase === 'incoming') finish(null, false) // I answered on another device
      else if (state.phase === 'outgoing') {
        if (ringTimer) clearTimeout(ringTimer)
        ringTimer = null
        stopTones()
        set({ phase: 'active', call: c, since: Date.now() })
      } else set({ call: c })
    }
    return
  }
  // A new call for me, and this device is free.
  if (c.status === 'ringing' && c.callee_id === me && c.ring_left > 1 && (state.phase === 'idle' || state.phase === 'over')) {
    turn++
    clearTimers()
    if (overTimer) clearTimeout(overTimer)
    overTimer = null
    const mine = turn
    set({ ...IDLE, enabled: state.enabled, phase: 'incoming', call: c, conversationId: c.conversation_id, otherId: c.caller_id })
    ringIncoming()
    void import('livekit-client').catch(() => {}) // have it ready by the time Accept is pressed
    ringTimer = setTimeout(() => {
      if (turn === mine && state.phase === 'incoming') finish(null, false) // rang out
    }, (c.ring_left + 2) * 1000)
  }
}

// ── called by the screens ────────────────────────────────────────────────────

/** Call the other person of a private chat. */
export async function startCall(conversationId: string, otherId: string): Promise<void> {
  if (state.phase !== 'idle' && state.phase !== 'over') {
    toast.error(t('You are already on a call'))
    return
  }
  turn++
  clearTimers()
  if (overTimer) clearTimeout(overTimer)
  overTimer = null
  const mine = turn
  unlockTones()
  set({ ...IDLE, enabled: state.enabled, phase: 'outgoing', conversationId, otherId })

  if (!(await openMic())) {
    if (turn === mine) finish(null, false)
    toast.error(t('Allow the microphone for this site to make and take calls.'))
    return
  }
  if (turn !== mine) { mic?.stop(); mic = null; return } // hung up while the microphone question was open

  let res
  try {
    res = await api.callStart(conversationId)
  } catch (e) {
    if (turn === mine) finish(null, false)
    toast.error(t((e as Error).message))
    return
  }
  if (turn !== mine) {
    // hung up before the server answered: take the call back
    void api.callEnd(res.call.id).catch(() => {})
    return
  }
  set({ call: res.call })
  if (!res.token || !res.url || res.call.status === 'ended') {
    finish(noteFor(res.call) ?? t('Call ended'))
    return
  }
  ringOutgoing()
  startPinging(res.call.id)
  ringTimer = setTimeout(() => {
    if (turn !== mine || state.phase !== 'outgoing') return
    void api.callEnd(res.call.id).catch(() => {})
    finish(t('No answer'))
  }, (res.call.ring_left + 1) * 1000)
  // Join now, so the voices connect the moment the other person accepts.
  join(res.url, res.token, mine).catch(() => {
    if (turn !== mine) return
    void api.callEnd(res.call.id).catch(() => {})
    finish(t('Could not connect the call'))
    void api.reportError('call_connect_failed', 'caller')
  })
}

export async function answerCall(): Promise<void> {
  const c = state.call
  if (state.phase !== 'incoming' || !c) return
  const mine = turn
  if (ringTimer) clearTimeout(ringTimer)
  ringTimer = null
  stopTones()
  unlockTones()
  set({ phase: 'connecting' })
  void clearNotifications(c.conversation_id)

  if (!(await openMic())) {
    if (turn !== mine) return
    void api.callDecline(c.id).catch(() => {})
    finish(null, false)
    toast.error(t('Allow the microphone for this site to make and take calls.'))
    return
  }
  if (turn !== mine) { mic?.stop(); mic = null; return }

  let res
  try {
    res = await api.callAnswer(c.id)
  } catch (e) {
    if (turn === mine) finish(t((e as Error).message))
    return
  }
  if (turn !== mine) {
    void api.callEnd(c.id).catch(() => {})
    return
  }
  if (!res.token || !res.url) {
    finish(t('Could not connect the call'))
    return
  }
  set({ phase: 'active', call: res.call, since: Date.now() })
  startPinging(c.id)
  join(res.url, res.token, mine).catch(() => {
    if (turn !== mine) return
    void api.callEnd(c.id).catch(() => {})
    finish(t('Could not connect the call'))
    void api.reportError('call_connect_failed', 'callee')
  })
}

export function declineCall(): void {
  const c = state.call
  if (state.phase !== 'incoming' || !c) return
  void api.callDecline(c.id).catch(() => {})
  void clearNotifications(c.conversation_id)
  finish(null, false)
}

export function hangUp(): void {
  if (state.phase === 'incoming') return declineCall()
  if (state.phase === 'idle' || state.phase === 'over') return
  const id = state.call?.id
  if (id) void api.callEnd(id).catch(() => {})
  finish(null)
}

export function toggleMute(): void {
  const muted = !state.muted
  set({ muted })
  if (mic) void (muted ? mic.mute() : mic.unmute()).catch(() => {})
}

/** The Speaker button: loudspeaker on, or sound at the ear. */
export function toggleSpeaker(): void {
  if (!state.canSpeaker || (state.phase !== 'outgoing' && state.phase !== 'connecting' && state.phase !== 'active')) return
  const loud = !state.speaker
  const mine = turn
  set({ speaker: loud }) // shown at once; put back if the phone refuses
  void applySound(routes, loud ? 'speaker' : 'ear', mic, room).then((ok) => {
    if (turn !== mine) return
    if (!ok) {
      set({ speaker: !loud })
      toast.error(t('This phone did not let the sound be switched.'))
    }
    // moving the microphone must not undo "mute"
    if (state.muted && mic) void mic.mute().catch(() => {})
  })
}

/** The "Turn sound on" button: the browser was holding the other person's voice back until a tap. */
export function unblockSound(): void {
  const r = room
  if (!r) return
  for (const el of speakers) void el.play().catch(() => {})
  void r.startAudio().then(() => { if (room === r) set({ soundBlocked: !r.canPlaybackAudio }) }).catch(() => {})
}

export function setMinimised(minimised: boolean): void {
  if (state.phase === 'outgoing' || state.phase === 'connecting' || state.phase === 'active') set({ minimised })
}
