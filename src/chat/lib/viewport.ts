/**
 * The part of the screen that is really visible on a phone.
 *
 * When the keyboard opens, a phone browser does not make the page shorter: it slides the
 * whole page up, so the top bar of the chat goes off the screen. This file measures what is
 * visible (the browser's "visual viewport") and writes it to two CSS values:
 *
 *   --hs-vh    height of the visible part, in px
 *   --hs-vtop  how far the page has been slid up, in px
 *
 * The chat page and every chat pop-up are sized from these (see index.css: .hs-chat-root,
 * .hs-sheet, .hs-card), so they always sit exactly in the visible part, above the keyboard.
 *
 * While the chat page is open, <html> also carries the class "hs-chat-page": the page behind
 * cannot scroll or bounce, and typing boxes use a text size that does not make an iPhone zoom in.
 */
let holders = 0
const listeners = new Set<() => void>()

function measure(): void {
  const vv = window.visualViewport
  // while the person has zoomed in with two fingers, leave the layout alone
  if (vv && vv.scale > 1.02) return
  const height = vv ? vv.height : window.innerHeight
  const top = vv ? Math.max(0, vv.offsetTop) : 0
  const style = document.documentElement.style
  style.setProperty('--hs-vh', `${Math.round(height * 100) / 100}px`)
  style.setProperty('--hs-vtop', `${Math.round(top * 100) / 100}px`)
  for (const l of listeners) l()
}

/** Call while the chat page is on screen; call the returned function when it leaves. */
export function holdViewport(): () => void {
  holders++
  if (holders === 1) {
    document.documentElement.classList.add('hs-chat-page')
    window.visualViewport?.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('scroll', measure)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
  }
  measure()
  let released = false
  return () => {
    if (released) return
    released = true
    holders--
    if (holders > 0) return
    window.visualViewport?.removeEventListener('resize', measure)
    window.visualViewport?.removeEventListener('scroll', measure)
    window.removeEventListener('resize', measure)
    window.removeEventListener('orientationchange', measure)
    const el = document.documentElement
    el.classList.remove('hs-chat-page')
    el.style.removeProperty('--hs-vh')
    el.style.removeProperty('--hs-vtop')
  }
}

/** Runs `fn` each time the visible part of the screen changes (keyboard opens or closes, phone is turned). */
export function onViewportChange(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
