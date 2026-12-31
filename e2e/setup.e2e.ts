import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { chromium, devices, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { setNotice } from './notice'

// "Phone setup first": chat is locked for Chat Test 2, who can still install the app, turn on
// notifications and get a test through Google's real push service. Chat Test 1 is on the list
// and watches the progress as superadmin. Needs real Chrome on this PC, like push.e2e.ts.
//
// The live setting `access` is "setup" while this runs and Chat Test 2 is taken off the list;
// both are put back at the end. It never sets "everyone".

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const API = env.VITE_SUPABASE_URL
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1', id: '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }

test.describe.configure({ mode: 'serial' })

let profile = ''
let chrome: BrowserContext
let page: Page
let list: string[] = []
let access = ''

async function server<T>(method: string, path: string, body?: unknown, prefer?: string): Promise<T> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${API}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Accept-Profile': 'chat', 'Content-Profile': 'chat', ...(prefer ? { Prefer: prefer } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status}`)
  const text = await res.text()
  return (text ? JSON.parse(text) : null) as T
}
const setting = async <T>(key: string) => (await server<{ value: T }[]>('GET', `settings?key=eq.${key}&select=value`))[0].value
const put = (key: string, value: unknown) => server('PATCH', `settings?key=eq.${key}`, { value })
const role = (r: string) => server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: r }, 'resolution=merge-duplicates')

async function signIn(p: Page, email: string) {
  await p.goto('/login')
  await p.locator('#email').fill(email)
  await p.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await p.locator('button[type=submit]').click()
  await p.waitForURL('**/dashboard', { timeout: 30_000 })
}
async function phone(browser: Browser, device: string): Promise<[BrowserContext, Page]> {
  const ctx = await browser.newContext({ ...devices[device], baseURL: 'http://localhost:5173' })
  const p = await ctx.newPage()
  await signIn(p, TWO.email)
  return [ctx, p]
}
const fits = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

test.beforeAll(async () => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await setNotice(env, true)
  list = await setting<string[]>('pilot_employees')
  access = await setting<string>('access')
  expect(access, 'chat is open to everyone: this test would lock people out').not.toBe('everyone')
  for (const t of ['push_subscriptions', 'push_outbox', 'device_setup']) await server('DELETE', `${t}?employee_id=eq.${TWO.id}`)
  await put('pilot_employees', [...new Set([...list.filter((x) => x !== TWO.id), ONE.id])])
  await put('access', 'setup')
  profile = mkdtempSync(join(tmpdir(), 'hs-chat-setup-'))
  chrome = await chromium.launchPersistentContext(profile, {
    channel: 'chrome', headless: false, viewport: { width: 1100, height: 760 }, permissions: ['notifications'],
    ignoreDefaultArgs: ['--disable-background-networking', '--disable-sync', '--disable-component-update'],
    baseURL: 'http://localhost:5173',
  })
  page = chrome.pages()[0] ?? (await chrome.newPage())
})

test.afterAll(async () => {
  await put('pilot_employees', list)
  await put('access', access)
  await role('admin')
  await server('DELETE', `device_setup?employee_id=in.(${ONE.id},${TWO.id})`)
  await chrome?.close()
  if (profile) rmSync(profile, { recursive: true, force: true })
})

test('Android: the strip on top of the Hub leads to the steps, chat is locked, and it fits the screen', async ({ browser }) => {
  const [ctx, p] = await phone(browser, 'Galaxy S9+')
  await expect(p.getByTestId('setup-banner')).toBeVisible()
  await expect(p.getByRole('button', { name: 'Phone Setup' }).last()).toBeVisible()
  await expect(p.getByRole('button', { name: 'Chat', exact: true })).toHaveCount(0)
  await p.screenshot({ path: 'test-results/screens/setup-hub-android.png' })
  await p.getByTestId('setup-banner').click()
  await expect(p.getByTestId('setup-page')).toBeVisible()
  await expect(p.getByTestId('setup-locked')).toContainText('Chat is not open yet')
  await expect(p.getByText('Location', { exact: true })).toHaveCount(0)
  await expect(p.locator('html[data-chat]')).toHaveCount(0) // no chat connection was opened

  // the browser offers the install: one button does it, and then says what to do next
  await p.evaluate(() => {
    const e = new Event('beforeinstallprompt') as Event & { prompt?: unknown; userChoice?: unknown }
    e.prompt = async () => { window.dispatchEvent(new Event('appinstalled')) }
    e.userChoice = Promise.resolve({ outcome: 'accepted' })
    window.dispatchEvent(e)
  })
  await p.getByRole('button', { name: 'Install app' }).click()
  await expect(p.getByText('Now close this page and open Hagerstone from your home screen.')).toBeVisible()
  await p.getByText('Notifications come late or not at all?').click()
  await expect(p.getByText('Samsung', { exact: true })).toBeVisible()
  await p.screenshot({ path: 'test-results/screens/setup-page-android.png', fullPage: true })
  expect(await fits(p)).toBe(true)

  await p.getByRole('button', { name: 'हिंदी' }).click()
  await expect(p.getByText('अपना फ़ोन तैयार करें')).toBeVisible()
  await expect(p.getByText('चैट अभी खुली नहीं है')).toBeVisible()
  await p.screenshot({ path: 'test-results/screens/setup-page-hindi.png', fullPage: true })
  expect(await fits(p)).toBe(true)
  await expect.poll(async () => (await server<{ installed: boolean }[]>('GET', `device_setup?employee_id=eq.${TWO.id}&platform=eq.android&select=installed`))[0]?.installed, { timeout: 15_000 }).toBe(true)
  await ctx.close()
})

test('iPhone: shows Add to Home Screen, and says notifications come after that', async ({ browser }) => {
  const [ctx, p] = await phone(browser, 'iPhone 13')
  await p.getByTestId('setup-banner').click()
  await expect(p.getByText('Add to Home Screen')).toBeVisible()
  await expect(p.getByText('notifications work only in the home screen app')).toBeVisible()
  expect(await fits(p)).toBe(true)
  await p.screenshot({ path: 'test-results/screens/setup-page-iphone.png', fullPage: true })
  await ctx.close()
})

test('a locked person turns notifications on, and the test really arrives', async () => {
  test.setTimeout(150_000) // Google's first registration in a brand-new Chrome took 35 s on 31 Dec 2026, without any of our code
  await signIn(page, TWO.email)
  await page.goto('/chat')
  await expect(page.getByTestId('setup-page')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send me a test' })).toBeVisible({ timeout: 100_000 })
  await page.getByRole('button', { name: 'Send me a test' }).click()
  await expect.poll(() => page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).some((n) => n.tag === 'test')), { timeout: 40_000 }).toBe(true)
  await page.getByTestId('test-arrived').getByRole('button', { name: 'Yes' }).click()
  await expect.poll(async () => (await server<{ test_result: string }[]>('GET', `device_setup?employee_id=eq.${TWO.id}&platform=eq.desktop&select=test_result`))[0]?.test_result).toBe('yes')
})

test('a chat message to a locked person stays silent on their device', async () => {
  const res = await fetch(`${API}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: env.VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ONE.email, password: env.CHAT_TEST_PASSWORD }),
  })
  const token = ((await res.json()) as { access_token: string }).access_token
  const rpc = async <T>(fn: string, args: unknown) => {
    const r = await fetch(`${API}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Profile': 'chat' }, body: JSON.stringify(args) })
    if (!r.ok) throw new Error(`${fn}: ${r.status}`)
    return (await r.json()) as T
  }
  const id = randomUUID()
  const conv = await rpc<string>('start_dm', { p_other: TWO.id })
  await rpc('send_message', { p_id: id, p_conversation: conv, p_kind: 'text', p_body: 'You should not see this yet' })
  expect(await server<unknown[]>('GET', `push_outbox?message_id=eq.${id}&select=id`)).toHaveLength(0)
})

test('the superadmin sees who is ready and what is missing', async ({ browser }) => {
  await role('superadmin')
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, baseURL: 'http://localhost:5173' })
  await ctx.addInitScript(() => sessionStorage.setItem('hs.loc.hide', '1'))
  const p = await ctx.newPage()
  await signIn(p, ONE.email)
  await expect(p.getByTestId('setup-banner')).toHaveCount(0)
  await p.goto('/chat')
  await p.getByLabel('Chat admin').click()
  await p.getByRole('tab', { name: 'Access' }).click()
  await expect(p.getByRole('radio', { name: /phone setup for everyone/ })).toBeChecked()
  await p.getByRole('tab', { name: 'Phone setup' }).click()
  const tab = p.getByTestId('setup-tab')
  await tab.getByLabel('Search a name').fill(TWO.name)
  await expect(tab.getByTestId('setup-person')).toHaveCount(1)
  await expect(tab.getByTestId('setup-person')).toContainText(/Android|iPhone/)
  await tab.getByLabel('Search a name').fill('')
  await p.waitForTimeout(300)
  await p.screenshot({ path: 'test-results/screens/setup-admin.png' })
  await ctx.close()
})

test('when chat opens for the person, the same open app turns into chat by itself', async () => {
  await put('pilot_employees', [...new Set([...list, ONE.id, TWO.id])])
  await page.bringToFront()
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))) // coming back to the app
  await expect(page.getByTestId('chat-root')).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('html[data-chat="online"]')).toBeAttached({ timeout: 20_000 })
})
