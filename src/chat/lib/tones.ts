/**
 * The sounds of a call, made in the browser (no sound files to download):
 * the ring on the phone that is being called, the "ringing…" tone the caller
 * hears, and a short beep when a call ends.
 *
 * A browser only lets a page make sound after the person has tapped or clicked
 * something on it. `unlockTones()` is called on the first tap anywhere in the
 * Hub, so a call that comes in later can ring. If the page was never touched,
 * the call still shows on screen and the phone vibrates; only the sound is missing.
 */

type Ctx = AudioContext
let ctx: Ctx | null = null
let loop: ReturnType<typeof setInterval> | null = null
let buzz: ReturnType<typeof setInterval> | null = null

function audio(): Ctx | null {
  try {
    if (!ctx) {
      const C = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!C) return null
      ctx = new C()
    }
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
    return ctx
  } catch {
    return null
  }
}

/** Call once from a tap or click. */
export function unlockTones(): void {
  audio()
}

/** One beep: `freq` hertz, starting `at` seconds from now, `len` seconds long. */
function beep(c: Ctx, freq: number, at: number, len: number, volume: number): void {
  const o = c.createOscillator()
  const g = c.createGain()
  o.type = 'sine'
  o.frequency.value = freq
  const t0 = c.currentTime + at
  // soft start and end, so it does not click
  g.gain.setValueAtTime(0, t0)
  g.gain.linearRampToValueAtTime(volume, t0 + 0.02)
  g.gain.setValueAtTime(volume, t0 + len - 0.04)
  g.gain.linearRampToValueAtTime(0, t0 + len)
  o.connect(g).connect(c.destination)
  o.start(t0)
  o.stop(t0 + len + 0.02)
}

export function stopTones(): void {
  if (loop) clearInterval(loop)
  loop = null
  if (buzz) clearInterval(buzz)
  buzz = null
  try {
    navigator.vibrate?.(0)
  } catch {
    // not supported: ignore
  }
}

function repeat(every: number, play: (c: Ctx) => void): void {
  stopTones()
  const once = () => {
    const c = audio()
    if (c && c.state === 'running') play(c)
  }
  once()
  loop = setInterval(once, every)
}

/** Somebody is calling this device. */
export function ringIncoming(): void {
  repeat(2400, (c) => {
    beep(c, 880, 0, 0.22, 0.22)
    beep(c, 1175, 0.26, 0.22, 0.22)
    beep(c, 880, 0.6, 0.22, 0.22)
    beep(c, 1175, 0.86, 0.22, 0.22)
  })
  const shake = () => {
    try {
      navigator.vibrate?.([350, 150, 350])
    } catch {
      // not supported: ignore
    }
  }
  shake()
  buzz = setInterval(shake, 2400)
}

/** What the caller hears while the other phone rings. */
export function ringOutgoing(): void {
  repeat(3000, (c) => {
    beep(c, 425, 0, 0.4, 0.07)
    beep(c, 425, 0.6, 0.4, 0.07)
  })
}

/** The call is over. */
export function endTone(): void {
  stopTones()
  const c = audio()
  if (c && c.state === 'running') {
    beep(c, 480, 0, 0.16, 0.1)
    beep(c, 380, 0.2, 0.22, 0.1)
  }
}
