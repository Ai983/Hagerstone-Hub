import { readFileSync } from 'node:fs'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { setNotice } from './notice'

// The work features, done by hand by two people in two real browsers against the live server:
// link card, star, pin, forward, poll, acknowledge + reminder, scheduled message, message to
// task, alerts from the Hub (bot chat), Hindi, and the superadmin health screen.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const API = env.VITE_SUPABASE_URL
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1', id: '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }
const GROUP = 'E2E test group'
const stamp = new Date().toISOString().slice(5, 19).replace('T', ' ')

test.describe.configure({ mode: 'serial' })

let ctx1: BrowserContext
let ctx2: BrowserContext
let p1: Page
let p2: Page

/** Server-side helper (service key; this never runs in a browser). */
async function server<T>(method: string, path: string, body?: unknown, prefer?: string): Promise<T> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${API}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Accept-Profile': 'chat',
      'Content-Profile': 'chat',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  const text = await res.text()
  return (text ? JSON.parse(text) : null) as T
}

async function signIn(browser: Browser, person: { email: string }, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport })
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
const bubble = (page: Page, text: string) => page.getByTestId('chat-message').filter({ hasText: text })
const row = (page: Page, title: string) => page.getByRole('button').filter({ hasText: title }).first()
const menu = (page: Page, text: string) => bubble(page, text).first().click({ button: 'right', position: { x: 12, y: 8 } })
const choose = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()

async function send(page: Page, text: string) {
  await composer(page).fill(text)
  await composer(page).press('Enter')
}

/** Opens the private chat with a person (start a chat with them; the same chat is reused). */
async function openDm(page: Page, name: string) {
  await page.goto('/chat')
  await page.getByLabel('New chat').click()
  await page.getByLabel('Search people').fill(name)
  await page.getByRole('dialog').getByRole('button').filter({ hasText: name }).click()
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/)
  await expect(composer(page)).toBeVisible()
}

async function openGroup(page: Page) {
  await page.goto('/chat')
  await expect(page.getByLabel('New chat')).toBeVisible()
  await row(page, GROUP).click()
  await expect(composer(page)).toBeVisible()
}

test.beforeAll(async ({ browser }) => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await setNotice(env, true)
  ;({ context: ctx1, page: p1 } = await signIn(browser, ONE))
  ;({ context: ctx2, page: p2 } = await signIn(browser, TWO))

  // the group both people share (made by chat.e2e.ts; made here if this file runs alone)
  await p1.goto('/chat')
  await expect(p1.getByLabel('New chat')).toBeVisible()
  if (!(await row(p1, GROUP).count())) {
    await p1.getByLabel('New chat').click()
    await p1.getByRole('button', { name: 'New group' }).click()
    await p1.getByLabel('Search people').fill(TWO.name)
    await p1.getByRole('dialog').getByRole('button').filter({ hasText: TWO.name }).click()
    await p1.getByLabel('Next').click()
    await p1.getByPlaceholder(/For example/).fill(GROUP)
    await p1.getByRole('button', { name: 'Create group' }).click()
    await expect(composer(p1)).toBeVisible()
  }
  await openDm(p1, TWO.name)
  await openDm(p2, ONE.name)
})

test.afterAll(async () => {
  await ctx1?.close()
  await ctx2?.close()
})

test('a web link gets a small card, fetched by the server, for both people', async () => {
  const text = `link ${stamp} https://en.wikipedia.org/wiki/Main_Page`
  await send(p1, text)
  const card = bubble(p2, `link ${stamp}`).getByTestId('link-card')
  await expect(card).toBeVisible({ timeout: 20_000 })
  await expect(card).toContainText('Wikipedia')
  await expect(bubble(p1, `link ${stamp}`).getByTestId('link-card')).toBeVisible()
  await p2.screenshot({ path: 'test-results/screens/work-link-card.png' })
})

test('a starred message is marked and can be found again from the Starred list', async () => {
  const text = `remember ${stamp}`
  await send(p1, text)
  await expect(bubble(p2, text)).toBeVisible({ timeout: 5_000 })
  await menu(p2, text)
  await choose(p2, 'Star')
  await expect(bubble(p2, text).getByLabel('Starred')).toBeVisible()
  await expect(bubble(p1, text).getByLabel('Starred')).toHaveCount(0) // a star is private

  await p2.goto('/chat')
  await p2.getByLabel('More').first().click()
  await p2.getByRole('menuitem', { name: 'Starred messages' }).click()
  const list = p2.getByRole('dialog', { name: 'Starred messages' })
  await expect(list.getByRole('button').filter({ hasText: text })).toBeVisible()
  await p2.screenshot({ path: 'test-results/screens/work-starred.png' })
  await list.getByRole('button').filter({ hasText: text }).click()
  await expect(list).toHaveCount(0)
  await expect(p2).toHaveURL(/\/chat\/[0-9a-f-]{36}$/)
  await expect(bubble(p2, text)).toBeVisible()

  await menu(p2, text)
  await choose(p2, 'Unstar')
  await expect(bubble(p2, text).getByLabel('Starred')).toHaveCount(0)
})

test('a pinned message stays at the top of the chat for both people until it is unpinned', async () => {
  const text = `remember ${stamp}`
  await menu(p1, text)
  await choose(p1, 'Pin')
  await expect(p1.getByLabel('Pinned message')).toContainText(text)
  await expect(p2.getByLabel('Pinned message')).toContainText(text, { timeout: 5_000 })
  await expect(p2.getByText(`${ONE.name} pinned a message`).last()).toBeVisible()
  await p2.screenshot({ path: 'test-results/screens/work-pinned.png' })

  await menu(p1, text)
  await choose(p1, 'Unpin')
  await expect(p2.getByLabel('Pinned message')).toHaveCount(0, { timeout: 5_000 })
})

test('a message is forwarded to a group and arrives marked Forwarded', async () => {
  const text = `remember ${stamp}`
  await menu(p1, text)
  await choose(p1, 'Forward')
  const dialog = p1.getByRole('dialog', { name: 'Forward to…' })
  await dialog.getByRole('option').filter({ hasText: GROUP }).click()
  await dialog.getByRole('button', { name: 'Forward', exact: true }).click()
  await expect(dialog).toHaveCount(0)

  await p2.goto('/chat')
  await expect(row(p2, GROUP)).toContainText(text, { timeout: 5_000 })
  await row(p2, GROUP).click()
  await expect(bubble(p2, text).last()).toContainText('Forwarded')
})

test('a poll: one person asks, the other votes, the count shows at once, then it is closed', async () => {
  const question = `Tea or coffee ${stamp}?`
  await openGroup(p1)
  await p1.getByLabel('Attach').click()
  await p1.getByRole('menuitem', { name: 'Poll' }).click()
  const form = p1.getByRole('dialog', { name: 'Create poll' })
  await form.getByPlaceholder('Ask a question').fill(question)
  await form.getByPlaceholder('Option 1').fill('Tea')
  await form.getByPlaceholder('Option 2').fill('Coffee')
  await form.getByRole('button', { name: 'Send poll' }).click()
  await expect(form).toHaveCount(0)

  const poll1 = p1.getByTestId('poll').filter({ hasText: question })
  const poll2 = p2.getByTestId('poll').filter({ hasText: question })
  await expect(poll2).toBeVisible({ timeout: 5_000 })
  await poll2.getByRole('radio', { name: 'Tea' }).click()
  await expect(poll2.getByRole('radio', { name: 'Tea' })).toHaveAttribute('aria-checked', 'true')
  await expect(poll1.getByTestId('poll-count').first()).toHaveText('1', { timeout: 5_000 })
  await expect(poll1).toContainText('1 person voted')
  await p1.screenshot({ path: 'test-results/screens/work-poll.png' })

  await menu(p1, question)
  await choose(p1, 'See votes')
  await expect(p1.getByRole('dialog').getByText(TWO.name)).toBeVisible()
  await p1.keyboard.press('Escape')

  await menu(p1, question)
  await choose(p1, 'Close poll')
  await expect(poll2).toContainText('Poll closed', { timeout: 5_000 })
  await expect(poll2.getByRole('radio', { name: 'Coffee' })).toBeDisabled()
})

test('acknowledge: asked for, reminded, tapped once, and the sender sees who has done it', async () => {
  const text = `Site closed on Sunday ${stamp}`
  await send(p1, text)
  await expect(bubble(p2, text)).toBeVisible({ timeout: 5_000 })
  await menu(p1, text)
  await choose(p1, 'Ask to acknowledge')

  const bar2 = bubble(p2, text).getByTestId('ack-bar')
  await expect(bar2.getByRole('button', { name: 'Acknowledge', exact: true })).toBeVisible({ timeout: 5_000 })

  await menu(p1, text)
  await choose(p1, 'Who acknowledged')
  const who = p1.getByRole('dialog', { name: 'Acknowledgements' })
  await expect(who).toContainText('Not yet')
  await expect(who).toContainText(TWO.name)
  await p1.screenshot({ path: 'test-results/screens/work-ack-dialog.png' })
  await who.getByRole('button', { name: 'Remind the rest' }).click()
  await expect(p2.getByText('Reminder: please acknowledge the message above.').last()).toBeVisible({ timeout: 5_000 })
  await p1.keyboard.press('Escape')

  await bar2.getByRole('button', { name: 'Acknowledge', exact: true }).click()
  await expect(bar2).toContainText('You acknowledged')
  await expect(bubble(p1, text).getByTestId('ack-bar')).toContainText('1 done', { timeout: 5_000 })
  await p2.screenshot({ path: 'test-results/screens/work-ack.png' })
})

test('a scheduled message waits in a private list, can be cancelled, and is sent by the server when due', async () => {
  // an earlier run that was stopped half-way may have left the test person's scheduled messages behind
  await server('DELETE', `scheduled_messages?sender_id=eq.${ONE.id}`)
  await openDm(p1, TWO.name)
  await openDm(p2, ONE.name)
  const text = `later ${stamp}`
  const dropped = `never ${stamp}`

  for (const body of [text, dropped]) {
    await composer(p1).fill(body)
    await p1.getByLabel('Attach').click()
    await p1.getByRole('menuitem', { name: 'Schedule message' }).click()
    const form = p1.getByRole('dialog', { name: 'Schedule message' })
    await expect(form.getByLabel('Message')).toHaveValue(body)
    await form.getByRole('button', { name: 'In 1 hour' }).click()
    await form.getByRole('button', { name: 'Schedule', exact: true }).click()
    await expect(form).toHaveCount(0)
    await expect(composer(p1)).toHaveValue('')
  }
  await expect(p1.getByText('2 scheduled messages')).toBeVisible()
  await expect(bubble(p2, text)).toHaveCount(0) // nothing has been sent yet

  await p1.getByRole('button', { name: /2 scheduled messages/ }).click()
  const list = p1.getByRole('dialog', { name: 'Scheduled messages' })
  await expect(list.getByTestId('scheduled-row')).toHaveCount(2)
  await p1.screenshot({ path: 'test-results/screens/work-scheduled.png' })
  await list.getByTestId('scheduled-row').filter({ hasText: dropped }).getByLabel('Cancel scheduled message').click()
  await expect(list.getByTestId('scheduled-row')).toHaveCount(1)
  await p1.keyboard.press('Escape')
  await expect(p1.getByText('1 scheduled message', { exact: true })).toBeVisible()

  // Make the remaining one due now and run the server's every-minute job by hand.
  await server('PATCH', `scheduled_messages?sender_id=eq.${ONE.id}&state=eq.pending&body=eq.${encodeURIComponent(text)}`, { send_at: new Date(Date.now() - 60_000).toISOString() }) // well in the past: this PC's clock and the server's can differ by a few seconds
  // (the server's own every-minute job may get there first; either way the message must arrive)
  await server<number>('POST', 'rpc/_send_scheduled', {})
  await expect(bubble(p2, text)).toBeVisible({ timeout: 5_000 })
  await expect(bubble(p1, text)).toBeVisible()
  await expect(p1.getByText('1 scheduled message', { exact: true })).toHaveCount(0, { timeout: 5_000 })
  await expect(bubble(p2, dropped)).toHaveCount(0)
})

test('"Make a task" opens the Hub task form filled in from the message', async () => {
  const text = `later ${stamp}`
  await menu(p1, text)
  await choose(p1, 'Make a task')
  const form = p1.getByRole('dialog', { name: 'Make a task' })
  await expect(form.getByLabel('Task')).toHaveValue(new RegExp(text))
  await expect(form.getByLabel('For').locator('option', { hasText: 'Myself' })).toHaveCount(1)
  await expect(form.getByLabel('For').locator('option', { hasText: TWO.name })).toHaveCount(1)
  await p1.screenshot({ path: 'test-results/screens/work-task.png' })
  // Not saved here: it would leave a test task in the Hub's real task list. The server side is covered by chat_95_work_tests.sql.
  await form.getByRole('button', { name: 'Cancel' }).click()
  await expect(form).toHaveCount(0)
})

test('an alert from the Hub arrives in a read-only "Hagerstone Bot" chat with a button', async () => {
  const text = `Your imprest request was approved ${stamp}`
  await p2.goto('/chat')
  await expect(p2.getByLabel('New chat')).toBeVisible()
  await server('POST', 'rpc/_bot_post', {
    p_employee: TWO.id, p_conversation: null, p_text: text,
    p_link: 'https://hub.hagerstone.com/dashboard', p_link_label: 'Open in Hub', p_bot: 'Finance',
  })
  const botRow = row(p2, 'Hagerstone Bot')
  await expect(botRow).toContainText(text, { timeout: 5_000 })
  await botRow.click()
  await expect(bubble(p2, text)).toBeVisible()
  await expect(bubble(p2, text)).toContainText('Finance')
  // a link into the Hub opens inside the app (no reload), so the button points at the page itself
  await expect(bubble(p2, text).getByRole('link', { name: /Open in Hub/ })).toHaveAttribute('href', '/dashboard')
  await expect(composer(p2)).toHaveCount(0)
  await expect(p2.getByText('You cannot reply in this chat')).toBeVisible()
  await p2.screenshot({ path: 'test-results/screens/work-bot-chat.png' })

  // nobody else has this chat, not even the other test person searching for it
  await p1.goto('/chat')
  await expect(p1.getByLabel('New chat')).toBeVisible()
  await expect(p1.getByText(text)).toHaveCount(0)
})

test('Hindi: the screens change language, the choice is remembered, and English comes back', async () => {
  await p2.goto('/chat')
  await p2.getByLabel('More').first().click()
  await p2.getByRole('menuitem', { name: 'हिंदी (Hindi)' }).click()
  await expect(p2.getByLabel('नई चैट')).toBeVisible()
  await row(p2, ONE.name).click()
  await expect(p2.getByLabel('मैसेज लिखें')).toBeVisible()
  await menu(p2, `later ${stamp}`)
  await expect(p2.getByRole('button', { name: 'जवाब दें', exact: true })).toBeVisible()
  await p2.screenshot({ path: 'test-results/screens/work-hindi-menu.png' })
  await p2.keyboard.press('Escape')
  await p2.screenshot({ path: 'test-results/screens/work-hindi.png' })

  await p2.reload()
  await expect(p2.getByLabel('नई चैट')).toBeVisible() // remembered on this device
  // what people wrote is never translated
  await expect(bubble(p2, `later ${stamp}`)).toBeVisible()

  await p2.getByLabel('और विकल्प').first().click()
  await p2.getByRole('menuitem', { name: 'English' }).click()
  await expect(p2.getByLabel('New chat')).toBeVisible()
})

test('the superadmin health screen shows live figures, and the WhatsApp nudge is off', async () => {
  // Chat Test 1 is a chat admin; make them superadmin for this one test.
  await server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: 'superadmin' }, 'resolution=merge-duplicates')
  try {
    await p1.goto('/chat')
    await p1.getByLabel('Chat admin').click()
    const panel = p1.getByRole('dialog')
    await expect(panel.getByRole('checkbox', { name: /WhatsApp nudge/ })).not.toBeChecked()
    await expect(panel.getByRole('checkbox', { name: /Link previews/ })).toBeChecked()
    await p1.screenshot({ path: 'test-results/screens/work-admin-overview.png' })

    await panel.getByRole('tab', { name: 'Health' }).click()
    const health = panel.getByTestId('health')
    await expect(health).toBeVisible()
    await expect(health).toContainText('Background jobs')
    await expect(health).toContainText('Scheduled messages')
    await p1.screenshot({ path: 'test-results/screens/work-health.png' })
  } finally {
    await server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: 'admin' }, 'resolution=merge-duplicates')
  }
})

test('on a phone: the poll, the acknowledge bar and the scheduled list fit the screen', async ({ browser }) => {
  const { context, page } = await signIn(browser, TWO, { width: 390, height: 800 })
  try {
    await page.goto('/chat')
    await row(page, GROUP).click()
    await expect(page.getByTestId('poll').last()).toBeVisible()
    await expect(page.getByTestId('ack-bar').last()).toBeVisible()
    // nothing may be wider than the phone
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(wide).toBeLessThanOrEqual(0)
    await page.screenshot({ path: 'test-results/screens/work-phone-group.png' })
    await page.getByTestId('chat-message').last().click({ button: 'right', position: { x: 12, y: 8 } })
    await expect(page.getByRole('button', { name: 'Forward', exact: true })).toBeVisible()
    await page.screenshot({ path: 'test-results/screens/work-phone-menu.png' })
  } finally {
    await context.close()
  }
})
