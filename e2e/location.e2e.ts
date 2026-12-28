import { readFileSync } from 'node:fs'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { setNotice } from './notice'

// Hub-wide location: the first-time notice, what happens when the browser blocks
// location, a real point matched to a real company site, and the rule that
// keeps the table small (a stay is two rows, not one every few minutes).
//
// The points are written for the test login "Chat Test 2" only and removed at the end.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const API = env.VITE_SUPABASE_URL
const TWO = { email: 'chat.test2@hagerstone.com', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }

test.describe.configure({ mode: 'serial' })

type Point = { id: string; site_name: string | null; latitude: number | null; source: string | null; captured_at: string }
type Site = { name: string; latitude: number; longitude: number; radius_meters: number | null }

let context: BrowserContext
let page: Page
let token = ''
let site: Site

async function hr<T>(path: string, init: RequestInit = {}): Promise<T> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${API}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Accept-Profile': 'hr',
      'Content-Profile': 'hr',
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  if (!res.ok) throw new Error(`hr ${path}: ${res.status} ${await res.text()}`)
  return (res.status === 204 ? null : await res.json()) as T
}

const points = () =>
  hr<Point[]>(`location_tracking?employee_id=eq.${TWO.id}&select=id,site_name,latitude,source,captured_at&order=captured_at.asc`)
const wipe = () => hr<null>(`location_tracking?employee_id=eq.${TWO.id}`, { method: 'DELETE' })
/** Pretend the stored points are older, so the "not more than one point every 45 s" rule does not hold up the test. */
async function age(minutes: number) {
  for (const p of await points()) {
    const at = new Date(new Date(p.captured_at).getTime() - minutes * 60_000).toISOString()
    await hr<null>(`location_tracking?id=eq.${p.id}`, { method: 'PATCH', body: JSON.stringify({ captured_at: at }) })
  }
}

async function ping(body: Record<string, unknown>, bearer = token) {
  const res = await fetch(`${API}/functions/v1/location-ping`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}`, apikey: env.VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> }
}

test.beforeAll(async ({ browser }) => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await wipe()
  await setNotice(env, true)
  const sites = await hr<Site[]>('sites?active=eq.true&latitude=not.is.null&select=name,latitude,longitude,radius_meters&order=name&limit=1')
  site = sites[0]
  expect(site, 'needs one active site with coordinates').toBeTruthy()

  const res = await fetch(`${API}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: TWO.email, password: env.CHAT_TEST_PASSWORD }),
  })
  token = ((await res.json()) as { access_token: string }).access_token

  context = await browser.newContext({ viewport: { width: 1280, height: 800 } }) // location NOT allowed yet
  page = await context.newPage()
  await page.goto('/login')
  await page.locator('#email').fill(TWO.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
})

test.afterAll(async () => {
  await context?.close()
  await wipe()
})

test('the first time, the Hub says what is shared and sends nothing before the person agrees', async () => {
  const card = page.getByRole('region', { name: 'Location' })
  await expect(card.getByText('Location while the Hub is open')).toBeVisible()
  await expect(card.getByText('shares your location with the company')).toBeVisible()
  await page.screenshot({ path: 'test-results/screens/location-notice.png' })
  await page.waitForTimeout(1500)
  expect(await points()).toHaveLength(0)
})

test('when the browser blocks location, a red bar stays with the steps for this device, and HR sees "GPS off"', async () => {
  await expect(page.getByTestId('location-notice')).toContainText('You are asked only once.')
  await page.getByRole('button', { name: 'Allow location' }).click() // this test browser refuses the request
  await expect(page.getByTestId('location-notice')).toHaveCount(0)
  const bar = page.getByTestId('location-off')
  await expect(bar).toBeVisible()
  await expect(bar).toContainText('Location is off')
  await expect.poll(async () => (await points()).map((p) => p.site_name)).toEqual(['GPS_OFF'])
  const [p] = await points()
  expect(p.latitude).toBeNull()
  expect(p.source).toBe('hub')

  // the bar opens the steps; "Try again" says plainly that it is still off
  await bar.click()
  const steps = page.getByTestId('location-steps')
  await expect(steps).toBeVisible()
  await expect(steps.getByRole('listitem').first()).toBeVisible()
  await page.screenshot({ path: 'test-results/screens/location-off-steps.png' })
  await steps.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText('Location is still off. Please follow the steps.')).toBeVisible()
  await page.keyboard.press('Escape')

  // the same person is never shown the first notice again on this device: only the red bar
  await page.reload()
  await expect(page.getByTestId('location-off')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('location-notice')).toHaveCount(0)
  await page.goto('/chat')
  await expect(page.getByTestId('location-off')).toBeVisible({ timeout: 20_000 }) // in chat it is part of the page
  await page.screenshot({ path: 'test-results/screens/location-off-chat.png' })
  await page.goto('/dashboard')
  expect((await points()).length, 'HR gets one "off" row per half hour, not one per page').toBe(1)
})

test('once it is switched on, "Try again" is enough: the bar goes and a point is saved, matched to the company site', async () => {
  await context.setGeolocation({ latitude: site.latitude, longitude: site.longitude, accuracy: 20 })
  await context.grantPermissions(['geolocation'])
  const bar = page.getByTestId('location-off')
  // some browsers tell the page by themselves; if the bar is still there, use it as a person would
  await page.waitForTimeout(1500)
  if (await bar.count()) {
    await bar.click()
    await page.getByTestId('location-steps').getByRole('button', { name: 'Try again' }).click()
  }
  await expect(bar).toHaveCount(0, { timeout: 20_000 })
  await expect.poll(async () => (await points()).length, { timeout: 30_000 }).toBe(2)
  const rows = await points()
  expect(rows[1].site_name).not.toBe('Outside')
  expect(rows[1].site_name).not.toBe('GPS_OFF')
  expect(rows[1].source).toBe('hub')
  console.log(`      matched site: ${rows[1].site_name === site.name ? 'the expected one' : 'a neighbouring one'}`)
  await expect(page.getByTestId('location-notice')).toHaveCount(0) // nothing left to tell
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('the device setup screen shows location as on', async () => {
  await page.goto('/chat')
  await page.getByLabel('Set up this device').click()
  await expect(page.getByRole('dialog').getByText('On while the Hub is open')).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: 'test-results/screens/device-setup.png' })
  await page.setViewportSize({ width: 390, height: 780 })
  await page.screenshot({ path: 'test-results/screens/device-setup-phone.png' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.keyboard.press('Escape')
})

test('staying in one place adds an "arrived" row and one "still here" row that is refreshed', async () => {
  const here = { latitude: site.latitude, longitude: site.longitude, accuracy: 20 }

  // too soon after the last point: not stored
  expect((await ping(here)).body).toMatchObject({ ok: true, saved: false, why: 'recent' })

  await age(2)
  expect((await ping(here)).body).toMatchObject({ saved: true })
  expect(await points()).toHaveLength(3) // GPS off, arrived, still here

  for (let i = 0; i < 3; i++) {
    await age(2)
    expect((await ping(here)).body).toMatchObject({ saved: true, refreshed: true })
  }
  expect(await points()).toHaveLength(3) // three more pings, no more rows

  // walking 600 m away is a new row, and so is the first point of the next stay
  await age(2)
  const away = { latitude: site.latitude + 0.0054, longitude: site.longitude, accuracy: 15 }
  const moved = await ping(away)
  expect(moved.body).toMatchObject({ saved: true })
  expect(moved.body.refreshed).toBeUndefined()
  expect(await points()).toHaveLength(4)
})

test('a point far from every site is stored as "Outside"', async () => {
  await age(2)
  const res = await ping({ latitude: 12.5, longitude: 62.0, accuracy: 25 }) // open sea
  expect(res.body).toMatchObject({ saved: true, site: 'Outside' })
})

test('the function cannot be misused', async () => {
  expect((await ping({ latitude: 28.5, longitude: 77.3 }, 'not-a-token')).status).toBe(401)
  expect((await ping({ latitude: 28.5, longitude: 77.3 }, env.VITE_SUPABASE_ANON_KEY)).status).toBe(401)
  await age(2)
  expect((await ping({ latitude: 999, longitude: 77.3 })).status).toBe(400)
  expect((await ping({ latitude: 0, longitude: 0 })).status).toBe(400)
  expect((await ping({})).status).toBe(400)

  // naming someone else in the request changes nothing: the row is still the caller's
  const before = (await points()).length
  await ping({ latitude: site.latitude, longitude: site.longitude, accuracy: 20, employee_id: '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f' })
  expect((await points()).length).toBe(before + 1)
  const other = await hr<Point[]>('location_tracking?employee_id=eq.48630bdc-ccdb-4063-8dfe-a0cf54d6a89f&latitude=not.is.null&select=id')
  expect(other).toHaveLength(0)

  // "location off" is recorded once, not on every check
  await age(2)
  expect((await ping({ gps_off: true })).body).toMatchObject({ saved: true, site: 'GPS_OFF' })
  expect((await ping({ gps_off: true })).body).toMatchObject({ saved: false, why: 'recent' })
})
