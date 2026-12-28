import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test'
import { setNotice } from './notice'

// A phone whose own notification service refuses to register (seen on an Android phone on
// the office Wi-Fi, 28 Dec 2026: "Registration failed - push service error"), and then works
// once the network changes. The app must explain what to do and then recover by itself.
// Needs the real Chrome, as push.e2e.ts does.
//   npx playwright test e2e/push-retry.e2e.ts

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const TWO = { email: 'chat.test2@hagerstone.com', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }

async function server<T>(method: string, path: string): Promise<T> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${env.VITE_SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Profile': 'chat', 'Accept-Profile': 'chat' },
  })
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status}`)
  return (method === 'GET' ? await res.json() : null) as T
}
const devices = async () => (await server<unknown[]>('GET', `push_subscriptions?employee_id=eq.${TWO.id}&select=id`)).length
const forget = async () => {
  await server('DELETE', `push_subscriptions?employee_id=eq.${TWO.id}`)
  await server('DELETE', `client_errors?employee_id=eq.${TWO.id}&kind=like.push_enable*`)
}

let profile: string
let context: BrowserContext
let page: Page

test.beforeAll(async () => {
  await setNotice(env, true)
  await forget()
  profile = mkdtempSync(join(tmpdir(), 'hs-chat-push-retry-'))
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: false,
    viewport: { width: 420, height: 860 },
    permissions: ['notifications'],
    ignoreDefaultArgs: ['--disable-background-networking', '--disable-sync', '--disable-component-update'],
    baseURL: 'http://localhost:5173',
  })
  await context.addInitScript(() => {
    sessionStorage.setItem('hs.loc.hide', '1')
    // The phone's notification service refuses, exactly as on that phone, until the test says the network changed.
    const real = PushManager.prototype.subscribe
    PushManager.prototype.subscribe = function (this: PushManager, ...args: Parameters<PushManager['subscribe']>) {
      if (localStorage.getItem('test.push.ok') !== '1') {
        return Promise.reject(new DOMException('Registration failed - push service error', 'AbortError'))
      }
      return real.apply(this, args)
    }
  })
  page = context.pages()[0] ?? (await context.newPage())
})

test.afterAll(async () => {
  await context?.close()
  if (profile) rmSync(profile, { recursive: true, force: true })
  await forget()
})

test('a phone that cannot register is told what to do, then registers by itself when the network changes', async () => {
  await page.goto('/login')
  await page.locator('#email').fill(TWO.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
  await page.goto('/chat')
  await expect(page.locator('html[data-chat="online"]')).toBeAttached({ timeout: 20_000 })

  await page.getByLabel('Set up this device').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Turn on' }).click()
  const help = dialog.getByTestId('push-help')
  await expect(help).toBeVisible()
  await expect(help).toContainText('Chat keeps trying by itself')
  await expect(help).toContainText('Switch Wi-Fi off, tap Turn on using mobile data')
  await expect(page.getByText('Check your internet')).toHaveCount(0)
  expect(await devices()).toBe(0)
  await page.screenshot({ path: 'test-results/push-retry-1-help.png' })

  // what the phone told the server, so the cause can be read from the Health screen
  await expect
    .poll(async () => (await server<{ detail: string }[]>('GET', `client_errors?employee_id=eq.${TWO.id}&kind=eq.push_enable_failed&select=detail`))[0]?.detail ?? '', { timeout: 15_000 })
    .toMatch(/^not-brave \S+ (app|tab) net=\S+ online=true: AbortError: Registration failed - push service error$/)

  // the network changes (Wi-Fi off, mobile data on): nobody taps anything
  await page.evaluate(() => {
    localStorage.setItem('test.push.ok', '1')
    window.dispatchEvent(new Event('online'))
  })
  await expect(dialog.getByText('On for this device')).toBeVisible({ timeout: 30_000 })
  await expect(help).toHaveCount(0)
  await expect.poll(devices, { timeout: 15_000 }).toBe(1)
  await page.screenshot({ path: 'test-results/push-retry-2-on.png' })
})
