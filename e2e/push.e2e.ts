import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { setNotice } from './notice'

// Notifications, end to end, through Google's real push service:
// the browser registers, the server sends, the notification shows up.
//
// Needs the real Chrome installed on this PC (the test browser that ships with
// Playwright cannot receive push), and its own profile folder, because a
// private/incognito window is not allowed to subscribe.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const BASE = 'http://localhost:5173'
const API = env.VITE_SUPABASE_URL
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }
const stamp = new Date().toISOString().slice(5, 19).replace('T', ' ')

test.describe.configure({ mode: 'serial' })

let profile: string
let context: BrowserContext
let page: Page
let oneToken = ''
let conversation = ''

/** Server-side look at the chat tables (service key; this never runs in a browser). */
async function admin<T>(path: string): Promise<T> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${API}/rest/v1/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}`, 'Accept-Profile': 'chat' } })
  if (!res.ok) throw new Error(`admin ${path}: ${res.status}`)
  return (await res.json()) as T
}

/** Chat Test 1 acts through the API only, like a phone somewhere else. */
async function asOne<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${API}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: env.VITE_SUPABASE_ANON_KEY,
      Authorization: `Bearer ${oneToken}`,
      'Content-Type': 'application/json',
      'Content-Profile': 'chat',
    },
    body: JSON.stringify(args),
  })
  if (!res.ok) throw new Error(`${fn}: ${res.status} ${await res.text()}`)
  return (await res.json()) as T
}

async function sendFromOne(text: string): Promise<string> {
  const id = randomUUID()
  await asOne('send_message', { p_id: id, p_conversation: conversation, p_kind: 'text', p_body: text })
  return id
}

type Shown = { title: string; body: string; tag: string }
const shown = (p: Page) =>
  p.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready
    return (await reg.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag }))
  }) as Promise<Shown[]>

const outboxOf = (message: string) =>
  admin<{ state: string; note: string | null }[]>(`push_outbox?message_id=eq.${message}&employee_id=eq.${TWO.id}&select=state,note`)

test.beforeAll(async () => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await setNotice(env, true)
  // A clean slate, so an earlier run (or one that stopped half-way) cannot affect this one:
  // no leftover device, and no earlier test notifications counting towards the 5-per-10-minutes limit.
  for (const path of [`push_subscriptions?employee_id=eq.${TWO.id}`, `push_outbox?employee_id=eq.${TWO.id}&kind=eq.test`]) {
    const key = env.HUB_SERVICE_ROLE_KEY
    await fetch(`${API}/rest/v1/${path}`, { method: 'DELETE', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Profile': 'chat' } })
  }
  profile = mkdtempSync(join(tmpdir(), 'hs-chat-push-'))
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1100, height: 760 },
    permissions: ['notifications'],
    // Playwright switches off Chrome's background connections by default; the push service needs them.
    ignoreDefaultArgs: ['--disable-background-networking', '--disable-sync', '--disable-component-update'],
    baseURL: BASE,
  })
  await context.addInitScript(() => sessionStorage.setItem('hs.loc.hide', '1')) // location has its own test
  page = context.pages()[0] ?? (await context.newPage())

  const res = await fetch(`${API}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ONE.email, password: env.CHAT_TEST_PASSWORD }),
  })
  oneToken = ((await res.json()) as { access_token: string }).access_token
  expect(oneToken).toBeTruthy()
  conversation = await asOne<string>('start_dm', { p_other: TWO.id })
})

test.afterAll(async () => {
  await context?.close()
  if (profile) rmSync(profile, { recursive: true, force: true })
})

test('signing in on a browser that allows notifications registers the device by itself', async () => {
  test.setTimeout(150_000) // Google's first registration in a brand-new Chrome took 35 s on 31 Dec 2026, without any of our code
  await page.goto('/login')
  await page.locator('#email').fill(TWO.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
  await page.goto('/chat')
  await expect(page.locator('html[data-chat="online"]')).toBeAttached({ timeout: 20_000 })

  await expect
    .poll(async () => (await admin<unknown[]>(`push_subscriptions?employee_id=eq.${TWO.id}&select=id`)).length, { timeout: 100_000 })
    .toBe(1)
  // nothing left to set up, so no reminder
  await expect(page.getByRole('region', { name: 'Notifications are off' })).toHaveCount(0)
})

test('"Send me a test" brings a real notification', async () => {
  await page.getByLabel('Set up this device').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('On for this device')).toBeVisible()
  const t0 = Date.now()
  await dialog.getByRole('button', { name: 'Send me a test' }).click()
  await expect.poll(async () => (await shown(page)).some((n) => n.tag === 'test'), { timeout: 40_000 }).toBe(true)
  console.log(`      test notification shown after ${Date.now() - t0} ms`)
  const n = (await shown(page)).find((x) => x.tag === 'test')!
  expect(n.title).toBe('Hagerstone')
  expect(n.body).toContain('working')
  await dialog.getByRole('button', { name: 'Done' }).click()
})

test('a message that arrives while the Hub is closed shows as a notification, and tapping it opens that chat', async () => {
  await page.goto('about:blank') // the Hub is not open anywhere now
  const text = `push while closed ${stamp}`
  const t0 = Date.now()
  const id = await sendFromOne(text)
  await expect.poll(async () => (await outboxOf(id))[0]?.state, { timeout: 40_000 }).toBe('sent')
  console.log(`      handed to the push service ${Date.now() - t0} ms after sending`)

  await page.goto('/dashboard')
  await expect.poll(async () => (await shown(page)).find((n) => n.tag === conversation)?.body, { timeout: 30_000 }).toBe(text)
  expect((await shown(page)).find((n) => n.tag === conversation)?.title).toBe(ONE.name)

  // A tap on the notification, as the browser would deliver it to the worker.
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
  await worker.evaluate(async (tag) => {
    const sw = self as unknown as ServiceWorkerGlobalScope
    const [n] = await sw.registration.getNotifications({ tag })
    sw.dispatchEvent(new NotificationEvent('notificationclick', { notification: n }))
  }, conversation)
  await expect(page).toHaveURL(new RegExp(`/chat/${conversation}$`))
  await expect(page.getByTestId('chat-message').filter({ hasText: text })).toBeVisible()
  // opening the chat removes its notification
  await expect.poll(async () => (await shown(page)).some((n) => n.tag === conversation), { timeout: 15_000 }).toBe(false)
})

test('no notification for a message the person is already looking at', async () => {
  await page.bringToFront()
  await expect(page.locator('html[data-chat="online"]')).toBeAttached()
  const text = `push while reading ${stamp}`
  const id = await sendFromOne(text)
  await expect(page.getByTestId('chat-message').filter({ hasText: text })).toBeVisible()
  await expect.poll(async () => (await outboxOf(id))[0]?.state, { timeout: 40_000 }).toBe('skipped')
  expect((await outboxOf(id))[0]?.note).toBe('already read')
  expect((await shown(page)).some((n) => n.body === text)).toBe(false)
})

const subscribedInBrowser = (p: Page) =>
  p.evaluate(async () => !!(await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()))
const devices = async () => (await admin<unknown[]>(`push_subscriptions?employee_id=eq.${TWO.id}&select=id`)).length

test('a device that dropped its subscription without telling us is removed at the next message', async () => {
  // e.g. the person cleared the site's data, or signed out while offline
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready
    await (await reg.pushManager.getSubscription())?.unsubscribe()
  })
  expect(await devices()).toBe(1) // the server does not know yet
  await page.goto('about:blank')
  const id = await sendFromOne(`push to a dead device ${stamp}`)
  await expect.poll(async () => (await outboxOf(id))[0]?.state, { timeout: 40_000 }).toBe('skipped')
  console.log(`      push service said: ${(await outboxOf(id))[0]?.note}`)
  expect(await devices()).toBe(0)

  // opening the Hub again registers the device afresh
  await page.goto('/chat')
  await expect.poll(devices, { timeout: 30_000 }).toBe(1)
})

test('signing out takes the device off the list, so it gets nothing more', async () => {
  await page.goto('/dashboard')
  await expect.poll(() => subscribedInBrowser(page), { timeout: 20_000 }).toBe(true)
  await page.getByRole('button', { name: 'Sign out' }).first().click()
  await page.waitForURL('**/login')
  // the browser itself can no longer receive anything, whatever the network did
  await expect.poll(() => subscribedInBrowser(page), { timeout: 10_000 }).toBe(false)

  const id = await sendFromOne(`push after sign-out ${stamp}`)
  // and the server forgets the device: at once (normal), or when the push service answers "gone"
  await expect.poll(devices, { timeout: 40_000 }).toBe(0)
  const row = (await outboxOf(id))[0]
  console.log(`      server removed the device ${row ? 'when the push service said it was gone' : 'at sign-out'}`)
  expect(row?.state ?? 'none').not.toBe('sent')
})
