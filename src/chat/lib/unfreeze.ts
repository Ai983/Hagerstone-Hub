/**
 * Keeps the chat from freezing after a pop-up closes.
 *
 * While a menu or pop-up is open, the pop-up library switches off taps on the page behind it
 * (body: pointer-events none) and switches them back on when it closes. When a menu and a
 * pop-up open and close within a split second of each other, the library can forget to switch
 * them back on, and the whole screen stops answering taps until the page is reloaded.
 *
 * This watches for that: if taps are off and no menu or pop-up is on screen, it turns them on.
 */
const OPEN = '[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-radix-popper-content-wrapper]'

export function keepTapsWorking(): () => void {
  let timer: number | undefined
  const check = () => {
    timer = undefined
    if (document.body.style.pointerEvents !== 'none') return
    if (document.querySelector(OPEN)) { timer = window.setTimeout(check, 300); return }
    document.body.style.pointerEvents = ''
  }
  const watch = new MutationObserver(() => {
    if (document.body.style.pointerEvents === 'none' && timer === undefined) timer = window.setTimeout(check, 300)
  })
  watch.observe(document.body, { attributes: true, attributeFilter: ['style'] })
  return () => {
    watch.disconnect()
    if (timer !== undefined) window.clearTimeout(timer)
  }
}
