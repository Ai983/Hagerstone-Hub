import { mkdirSync, readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { setNotice } from './notice'

// Every chat screen on a phone: the admin panel and each of its tabs, the menus and every
// pop-up. Nothing may stick out of the screen, and every pop-up must fit inside it.
// Chat Test 1 is made superadmin for the length of this test, then set back to chat admin.
//   npx playwright test e2e/phone.e2e.ts
// Screenshots go to test-results/phone/.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ONE = '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f'
const GROUP = 'E2E test group'
const SHOTS = 'test-results/phone'
const LANG_KEY = 'hs.chat.lang'
mkdirSync(SHOTS, { recursive: true })

const PHONES = [
  { name: 'small-320x568', width: 320, height: 568 },
  { name: 'android-360x640', width: 360, height: 640 },
  { name: 'iphone-390x844', width: 390, height: 844 },
]

async function server(path: string, method: string, body?: unknown) {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${env.VITE_SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Profile': 'chat', 'Accept-Profile': 'chat' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status}`)
}
const setRole = (role: string) => server(`user_roles?employee_id=eq.${ONE}`, 'PATCH', { role })

test.beforeAll(async () => {
  await setNotice(env, true)
  await setRole('superadmin')
})
test.afterAll(async () => {
  await setRole('admin')
})

/** Nothing on the page, and nothing inside the open pop-up, may be wider than the screen. */
async function fits(page: Page, where: string) {
  const r = await page.evaluate(() => {
    const win = window.innerWidth
    const tall = window.innerHeight
    const out: string[] = []
    if (document.documentElement.scrollWidth > win + 1) out.push(`page is ${document.documentElement.scrollWidth}px wide`)
    for (const el of document.querySelectorAll<HTMLElement>('[role=dialog], [role=menu]')) {
      const b = el.getBoundingClientRect()
      if (b.width === 0) continue
      if (b.left < -1 || b.right > win + 1) out.push(`pop-up runs from ${Math.round(b.left)} to ${Math.round(b.right)}`)
      if (b.top < -1 || b.bottom > tall + 1) out.push(`pop-up runs from top ${Math.round(b.top)} to ${Math.round(b.bottom)}`)
      // something inside is wider than its box and is not in a strip that scrolls sideways on purpose
      for (const child of el.querySelectorAll<HTMLElement>('*')) {
        const c = child.getBoundingClientRect()
        if (c.width === 0 || c.height === 0) continue
        if (child.closest('[data-scroll-x]')) continue
        if (c.right > win + 1 || c.left < -1) {
          out.push(`"${(child.innerText || child.tagName).slice(0, 30)}" sticks out (${Math.round(c.left)}..${Math.round(c.right)})`)
          break
        }
      }
    }
    return { out, win }
  })
  for (const o of r.out) problems.push(`${where}: ${o}`)
}
let problems: string[] = []

for (const phone of PHONES) {
  test(`phone screens: ${phone.name}`, async ({ browser }) => {
    test.setTimeout(240_000)
    const context = await browser.newContext({ viewport: { width: phone.width, height: phone.height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
    await context.addInitScript(() => { try { sessionStorage.setItem('hs.loc.hide', '1') } catch { /* blank page */ } })
    const page = await context.newPage()
    problems = []
    const shot = (name: string) => page.screenshot({ path: `${SHOTS}/${phone.name}-${name}.png` })
    try {
      await page.goto('/login')
      await page.locator('#email').fill('chat.test1@hagerstone.com')
      await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
      await page.locator('button[type=submit]').click()
      await page.waitForURL('**/dashboard', { timeout: 30_000 })
      await page.goto('/chat')
      await expect(page.getByLabel('New chat')).toBeVisible({ timeout: 30_000 })
      await fits(page, 'chat list')
      await shot('01-list')

      // ── the list's menu ──
      await page.getByLabel('More').click()
      await expect(page.getByRole('menu')).toBeVisible()
      await fits(page, 'list menu')
      await shot('02-list-menu')
      await page.keyboard.press('Escape')

      // ── admin panel, every tab ──
      await page.getByLabel('Chat admin').click()
      const panel = page.getByRole('dialog')
      await expect(panel).toBeVisible()
      const tabs = ['Overview', 'Access', 'Health', 'Roles', 'Groups', 'Private chats', 'Audit log']
      for (const [i, name] of tabs.entries()) {
        const tab = panel.getByRole('tab', { name, exact: true })
        await tab.scrollIntoViewIfNeeded()
        await tab.click()
        await expect(tab).toHaveAttribute('aria-selected', 'true')
        await page.waitForTimeout(700)
        await fits(page, `admin panel: ${name}`)
        await shot(`03-admin-${i + 1}-${name.toLowerCase().replace(/ /g, '-')}`)
      }
      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)

      // ── this phone (notifications, app) ──
      await page.getByLabel('Set up this device').click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.waitForTimeout(600)
      await fits(page, 'device set-up')
      await shot('04-device')
      await page.keyboard.press('Escape')

      // ── my profile, starred ──
      await page.getByLabel('More').click()
      await page.getByRole('menuitem', { name: 'My profile' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.waitForTimeout(400)
      await fits(page, 'my profile')
      await shot('04b-profile')
      await page.keyboard.press('Escape')
      await page.getByLabel('More').click()
      await page.getByRole('menuitem', { name: 'Starred messages' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await fits(page, 'starred')
      await shot('04c-starred')
      await page.keyboard.press('Escape')

      // ── new chat / new group ──
      await page.getByLabel('New chat').click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await fits(page, 'new chat')
      await shot('05-new-chat')
      await page.keyboard.press('Escape')

      // ── an open group ──
      await page.getByRole('button').filter({ hasText: GROUP }).first().click()
      const box = page.getByLabel('Type a message')
      await expect(box).toBeVisible()
      await expect(page.getByTestId('chat-message').last()).toBeVisible()
      await fits(page, 'open chat')
      await shot('06-chat')

      // ── the keyboard opens: the visible screen gets shorter and (on iPhone) slides down ──
      await box.click()
      await page.evaluate((h) => {
        const vv = window.visualViewport!
        Object.defineProperty(vv, 'height', { configurable: true, get: () => h })
        Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => 40 })
        vv.dispatchEvent(new Event('resize'))
      }, Math.round(phone.height * 0.55))
      await page.waitForTimeout(300)
      const held = await page.evaluate(() => {
        const root = document.querySelector('[data-testid=chat-root]')!.getBoundingClientRect()
        const type = document.querySelector('[aria-label="Type a message"]')!.getBoundingClientRect()
        const last = [...document.querySelectorAll('[data-testid=chat-message]')].pop()!.getBoundingClientRect()
        return { top: Math.round(root.top), bottom: Math.round(root.bottom), boxBottom: Math.round(type.bottom), boxTop: Math.round(type.top), lastBottom: Math.round(last.bottom), font: parseFloat(getComputedStyle(document.querySelector('[aria-label="Type a message"]')!).fontSize) }
      })
      const visibleBottom = 40 + Math.round(phone.height * 0.55)
      if (held.top !== 40 || Math.abs(held.bottom - visibleBottom) > 1) problems.push(`keyboard: chat is at ${held.top}..${held.bottom}, visible screen is 40..${visibleBottom}`)
      if (held.boxBottom > visibleBottom + 1) problems.push(`keyboard: the typing box ends at ${held.boxBottom}, below the visible screen (${visibleBottom})`)
      if (held.lastBottom > held.boxTop + 1) problems.push('keyboard: the last message is hidden behind the typing box')
      if (held.font < 16) problems.push(`typing box text is ${held.font}px: an iPhone zooms the page below 16px`)
      await shot('06b-keyboard')
      await page.evaluate(() => {
        const vv = window.visualViewport as unknown as Record<string, unknown>
        delete vv.height
        delete vv.offsetTop
        window.visualViewport!.dispatchEvent(new Event('resize'))
      })
      await page.waitForTimeout(200)

      await page.getByLabel('Attach').click()
      await expect(page.getByRole('menu')).toBeVisible()
      await fits(page, 'attach menu')
      await shot('07-attach')
      await page.getByRole('menuitem', { name: 'Poll' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await fits(page, 'new poll')
      await shot('08-poll')
      await page.keyboard.press('Escape')

      await page.getByLabel('Attach').click()
      await page.getByRole('menuitem', { name: 'Schedule message' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await fits(page, 'schedule message')
      await shot('09-schedule')
      await page.keyboard.press('Escape')

      await page.getByLabel('Chat menu').click()
      await expect(page.getByRole('menu')).toBeVisible()
      await fits(page, 'chat menu')
      await shot('10-chat-menu')
      await page.keyboard.press('Escape')

      // ── one message's options ──
      await page.getByTestId('chat-message').last().click({ button: 'right' })
      const menu = page.getByRole('dialog', { name: 'Message options' })
      await expect(menu).toBeVisible()
      await fits(page, 'message options')
      await shot('11-message-menu')
      await menu.getByRole('button', { name: 'Make a task' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await page.waitForTimeout(500)
      await fits(page, 'make a task')
      await shot('12-task')
      await page.keyboard.press('Escape')

      await page.getByTestId('chat-message').last().click({ button: 'right' })
      await page.getByRole('dialog', { name: 'Message options' }).getByRole('button', { name: 'Forward' }).click()
      await expect(page.getByRole('dialog')).toBeVisible()
      await fits(page, 'forward')
      await shot('13-forward')
      await page.keyboard.press('Escape')

      // ── group details ──
      await page.getByLabel('Chat details').click()
      await page.waitForTimeout(600)
      await fits(page, 'group info')
      await shot('14-group-info')
      expect(problems, 'things that do not fit the screen').toEqual([])
    } finally {
      await context.close()
    }
  })
}

// The same screens in Hindi: Hindi words are often longer, so this is where a row would break.
test('phone screens in Hindi: 320x568', async ({ browser }) => {
  test.setTimeout(240_000)
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
  await context.addInitScript((key) => {
    try { sessionStorage.setItem('hs.loc.hide', '1'); localStorage.setItem(key, 'hi') } catch { /* blank page */ }
  }, LANG_KEY)
  const page = await context.newPage()
  problems = []
  const shot = (name: string) => page.screenshot({ path: `${SHOTS}/hindi-320x568-${name}.png` })
  try {
    await page.goto('/login')
    await page.locator('#email').fill('chat.test1@hagerstone.com')
    await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
    await page.locator('button[type=submit]').click()
    await page.waitForURL('**/dashboard', { timeout: 30_000 })
    await page.goto('/chat')
    await expect(page.getByLabel('नई चैट')).toBeVisible({ timeout: 30_000 })
    await fits(page, 'hindi: chat list')
    await shot('01-list')

    await page.getByLabel('चैट एडमिन').click()
    const panel = page.getByRole('dialog')
    await expect(panel).toBeVisible()
    const count = await panel.getByRole('tab').count()
    expect(count).toBe(10)
    for (let i = 0; i < count; i++) {
      const tab = panel.getByRole('tab').nth(i)
      await tab.click()
      await expect(tab).toHaveAttribute('aria-selected', 'true')
      await page.waitForTimeout(700)
      await fits(page, `hindi: admin tab ${i + 1}`)
      await shot(`02-admin-${i + 1}`)
    }
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    await page.getByLabel('यह डिवाइस सेट करें').click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await page.waitForTimeout(600)
    await fits(page, 'hindi: device set-up')
    await shot('03-device')
    await page.keyboard.press('Escape')

    await page.getByLabel('नई चैट').click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await fits(page, 'hindi: new chat')
    await shot('04-new-chat')
    await page.keyboard.press('Escape')

    await page.getByRole('button').filter({ hasText: GROUP }).first().click()
    await expect(page.getByLabel('मैसेज लिखें')).toBeVisible()
    await expect(page.getByTestId('chat-message').last()).toBeVisible()
    await fits(page, 'hindi: open chat')
    await shot('05-chat')

    await page.getByLabel('फ़ाइल जोड़ें').click()
    await expect(page.getByRole('menu')).toBeVisible()
    await fits(page, 'hindi: attach menu')
    await shot('06-attach')
    await page.keyboard.press('Escape')

    await page.getByTestId('chat-message').last().click({ button: 'right' })
    const menu = page.getByRole('dialog', { name: 'मैसेज के विकल्प' })
    await expect(menu).toBeVisible()
    await page.waitForTimeout(400)
    await fits(page, 'hindi: message options')
    await shot('07-message-menu')
    await page.keyboard.press('Escape')

    await page.getByLabel('चैट की जानकारी').click()
    await page.waitForTimeout(600)
    await fits(page, 'hindi: group info')
    await shot('08-group-info')
    expect(problems, 'things that do not fit the screen in Hindi').toEqual([])
  } finally {
    await context.close()
  }
})
