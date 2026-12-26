import { readFileSync } from 'node:fs'
import { expect, test, type Browser, type Page } from '@playwright/test'

// Message timing as a person sees it, in two real browsers against the live server:
// how long until the chat opens, until a sent message shows one tick, until it appears
// on the other person's screen, and until the ticks turn blue. Prints the numbers.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2' }
const ROUNDS = 25

async function signIn(browser: Browser, person: { email: string }) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await context.addInitScript(() => sessionStorage.setItem('hs.loc.hide', '1'))
  const page = await context.newPage()
  await page.goto('/login')
  await page.locator('#email').fill(person.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
  return { context, page }
}
const composer = (page: Page) => page.getByLabel('Type a message')
const row = (page: Page, title: string) => page.getByRole('button').filter({ hasText: title }).first()
const stats = (list: number[]) => {
  const s = [...list].sort((a, b) => a - b)
  const at = (p: number) => Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))])
  return `middle ${at(50)} ms, 95% under ${at(95)} ms, slowest ${Math.round(s[s.length - 1])} ms (${s.length} tries)`
}

/** Starts a clock inside the page that notes the moment a text or a tick first shows up. */
async function watch(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __seen: Record<string, number>; __want: { key: string; text: string; tick?: string }[] }
    w.__seen = {}
    w.__want = []
    const check = () => {
      if (!w.__want.length) return
      const bubbles = Array.from(document.querySelectorAll('[data-testid="chat-message"]')).slice(-8)
      for (const want of w.__want) {
        if (w.__seen[want.key]) continue
        const b = bubbles.find((el) => el.textContent?.includes(want.text))
        if (b && (!want.tick || b.querySelector(`svg[aria-label="${want.tick}"]`))) w.__seen[want.key] = performance.timeOrigin + performance.now()
      }
    }
    new MutationObserver(check).observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true })
  })
}
const want = (page: Page, key: string, text: string, tick?: string) =>
  page.evaluate((x) => { (window as unknown as { __want: unknown[] }).__want.push(x) }, { key, text, tick })
const seen = (page: Page, key: string, timeout = 10_000) =>
  page.waitForFunction((k) => (window as unknown as { __seen: Record<string, number> }).__seen[k], key, { timeout }).then((h) => h.jsonValue() as Promise<number>)

test('message timing between two people', async ({ browser }) => {
  test.setTimeout(240_000)
  const a = await signIn(browser, ONE)
  const b = await signIn(browser, TWO)
  try {
    // opening chat
    let t = Date.now()
    await a.page.goto('/chat')
    await expect(a.page.getByLabel('New chat')).toBeVisible({ timeout: 30_000 })
    const openList = Date.now() - t
    await b.page.goto('/chat')
    await expect(b.page.getByLabel('New chat')).toBeVisible({ timeout: 30_000 })
    for (const p of [a.page, b.page]) {
      const welcome = p.getByRole('dialog', { name: 'Welcome to Hagerstone Chat' })
      if (await welcome.isVisible()) await welcome.getByRole('button', { name: 'I understand' }).click()
    }
    t = Date.now()
    await row(a.page, TWO.name).click()
    await expect(a.page.getByTestId('chat-message').last()).toBeVisible()
    const openChat = Date.now() - t
    await row(b.page, ONE.name).click()
    await expect(composer(b.page)).toBeVisible()
    // a chat with unread messages opens at the first unread one: go to the end on both screens
    for (const p of [a.page, b.page]) {
      await p.waitForTimeout(800)
      const latest = p.getByLabel('Go to latest message')
      if (await latest.isVisible()) await latest.click()
      await expect(latest).toHaveCount(0)
    }
    await watch(a.page)
    await watch(b.page)

    const sent: number[] = []
    const arrived: number[] = []
    const blue: number[] = []
    for (let i = 0; i < ROUNDS; i++) {
      const text = `timing ${Date.now()} #${i + 1}`
      await want(a.page, `sent${i}`, text, 'Sent')
      await want(a.page, `d${i}`, text, 'Delivered')
      await want(a.page, `read${i}`, text, 'Read')
      await want(b.page, `got${i}`, text)
      await composer(a.page).fill(text)
      const t0 = await a.page.evaluate(() => performance.timeOrigin + performance.now())
      await composer(a.page).press('Enter')
      const got = await seen(b.page, `got${i}`)
      const read = await seen(a.page, `read${i}`)
      // one tick may be skipped on screen when delivery is faster than a repaint: take the first tick of any kind
      const ticks = await a.page.evaluate((k) => {
        const s = (window as unknown as { __seen: Record<string, number> }).__seen
        return Math.min(s[`sent${k}`] ?? Infinity, s[`d${k}`] ?? Infinity, s[`read${k}`] ?? Infinity)
      }, i)
      sent.push(ticks - t0)
      arrived.push(got - t0)
      blue.push(read - t0)
      await a.page.waitForTimeout(150)
    }

    // reading older messages: scroll to the top once and wait for an older page
    t = Date.now()
    const before = await a.page.getByTestId('chat-message').count()
    await a.page.getByTestId('chat-message').first().scrollIntoViewIfNeeded()
    await a.page.mouse.wheel(0, -4000)
    await a.page.waitForFunction((n) => document.querySelectorAll('[data-testid="chat-message"]').length !== n, before, { timeout: 10_000 }).catch(() => {})
    const older = Date.now() - t

    console.log('\n════════ MESSAGE TIMING (as seen on screen) ════════')
    console.log(`chat list opens            : ${openList} ms`)
    console.log(`a chat opens               : ${openChat} ms`)
    console.log(`older messages load        : ${older} ms`)
    console.log(`Enter -> first tick        : ${stats(sent)}`)
    console.log(`Enter -> on the other screen: ${stats(arrived)}`)
    console.log(`Enter -> blue ticks        : ${stats(blue)}`)
    const mid = [...arrived].sort((x, y) => x - y)[Math.floor(arrived.length / 2)]
    expect(mid, 'a message should reach the other screen in under a second').toBeLessThan(1000)
  } finally {
    await a.context.close()
    await b.context.close()
  }
})
