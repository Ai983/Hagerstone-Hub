// Proves the lock ("only chosen people") on a Hub build that has chat and location switched ON,
// which is what the live Hub runs: a person who is not on the list must see nothing new and
// send nothing, a person on the list gets chat, and adding a person takes effect on reload.
//
//   1. node scripts/chat/test-logins.mjs
//   2. npm run build && npx vite preview --port 4173 --strictPort      (or any address serving the build)
//   3. node scripts/chat/lock-check.mjs http://localhost:4173
//   4. node scripts/chat/test-logins.mjs --off
//
// During the run "Chat Test 2" is taken off the list and "Chat Test 1" is kept on it;
// the list is put back exactly as it was at the end. Nothing secret is printed.
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const base = (process.argv[2] ?? 'http://localhost:4173').replace(/\/$/, '')
const env = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const API = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const ONE = { email: 'chat.test1@hagerstone.com', id: '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f' }
const TWO = { email: 'chat.test2@hagerstone.com', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }

let failed = 0
const say = (ok, what) => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
}

/** Server side only (service key): read and write the list. */
async function setting(key, value) {
  const k = env.HUB_SERVICE_ROLE_KEY
  const headers = { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', 'Accept-Profile': 'chat', 'Content-Profile': 'chat' }
  if (value === undefined) {
    const res = await fetch(`${API}/rest/v1/settings?key=eq.${key}&select=value`, { headers })
    if (!res.ok) throw new Error(`read ${key}: ${res.status}`)
    return (await res.json())[0]?.value
  }
  const res = await fetch(`${API}/rest/v1/settings?key=eq.${key}`, { method: 'PATCH', headers, body: JSON.stringify({ value }) })
  if (!res.ok) throw new Error(`write ${key}: ${res.status}`)
}

async function token(email) {
  const res = await fetch(`${API}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.VITE_SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: env.CHAT_TEST_PASSWORD }),
  })
  if (!res.ok) throw new Error(`sign-in failed for a test login (http ${res.status})`)
  return (await res.json()).access_token
}

/** Opens a browser signed in as this person and records everything it asks the server for. */
async function open(browser, person) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  const calls = []
  const sockets = []
  const errors = []
  page.on('request', (r) => {
    const h = r.headers()
    if (h['content-profile'] === 'chat' || h['accept-profile'] === 'chat' || /location-ping|chat-push|\/sw\.js|manifest\.webmanifest|version\.json/.test(r.url())) {
      calls.push(r.url().replace(/\?.*/, '').replace(API, '').replace(base, ''))
    }
  })
  page.on('websocket', (ws) => {
    ws.on('framesent', (f) => { if (typeof f.payload === 'string' && f.payload.includes('chat:user')) sockets.push('joined') })
  })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.goto(`${base}/login`)
  await page.locator('#email').fill(person.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
  return { context, page, calls, sockets, errors }
}

const accessWas = await setting('access')
const listWas = await setting('pilot_employees')
const browser = await chromium.launch()
try {
  await setting('access', 'pilot')
  await setting('pilot_employees', [...new Set([...listWas.filter((x) => x !== TWO.id), ONE.id])])

  // ── a person who is NOT on the list ─────────────────────────────────────────────
  console.log('\nA person who is not on the list:')
  const out = await open(browser, TWO)
  await out.page.waitForTimeout(5000) // time for anything in the background to start
  say((await out.page.getByRole('button', { name: /^Chat/ }).count()) === 0, 'no Chat button on the dashboard')
  say((await out.page.getByText(/shares your location/i).count()) === 0, 'no location notice')
  say(await out.page.evaluate(() => !document.querySelector('link[rel="manifest"]')), 'no "install as app" offer (no manifest link)')
  say((await out.page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)) === 0, 'no service worker is installed')
  await out.page.goto(`${base}/chat`)
  await out.page.waitForURL('**/dashboard', { timeout: 15_000 }).catch(() => {})
  say(/\/dashboard$/.test(out.page.url()), `typing the /chat address by hand goes back to the dashboard (${new URL(out.page.url()).pathname})`)
  await out.page.waitForTimeout(3000)
  const other = [...new Set(out.calls)].filter((c) => c !== '/rest/v1/rpc/access')
  say(out.calls.includes('/rest/v1/rpc/access') && other.length === 0,
    `the only thing the browser asks is "is chat on for me?" (${out.calls.length} request${out.calls.length === 1 ? '' : 's'})${other.length ? ', but also: ' + other.join(', ') : ''}`)
  say(out.sockets.length === 0, 'no live chat connection is opened')
  say(out.errors.length === 0, `no errors on the page${out.errors.length ? ': ' + out.errors.slice(0, 3).join(' | ') : ''}`)

  // the server refuses the same person directly, whatever a browser does
  const t2 = await token(TWO.email)
  const direct = async (path, body) => fetch(`${API}${path}`, {
    method: 'POST',
    headers: { apikey: env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${t2}`, 'Content-Profile': 'chat', 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  for (const fn of ['bootstrap', 'list_conversations', 'directory']) {
    const res = await direct(`/rest/v1/rpc/${fn}`)
    const text = await res.text()
    say(!res.ok && /not switched on for you yet/.test(text), `the server refuses "${fn}" for this person (http ${res.status})`)
  }
  const ping = await direct('/functions/v1/location-ping', { latitude: 28.4595, longitude: 77.0266, accuracy: 30 })
  const pingBody = await ping.json().catch(() => ({}))
  say(ping.ok && pingBody.saved === false && pingBody.enabled === false && pingBody.why === 'locked',
    `the server does not store a location sent for this person (${JSON.stringify(pingBody)})`)

  const t0 = Date.now()
  await out.page.getByRole('button', { name: 'Sign out' }).first().click()
  await out.page.waitForURL('**/login', { timeout: 15_000 })
  say(Date.now() - t0 < 3000, `sign-out is quick (${Date.now() - t0} ms)`)
  await out.page.locator('#email').fill(TWO.email)
  await out.page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await out.page.locator('button[type=submit]').click()
  await out.page.waitForURL('**/dashboard', { timeout: 30_000 }).catch(() => {})
  say(/\/dashboard$/.test(out.page.url()), 'signing in again in the same tab works first time')

  // ── a person who IS on the list ─────────────────────────────────────────────────
  console.log('\nA person who is on the list:')
  const inn = await open(browser, ONE)
  await inn.page.getByRole('button', { name: /^Chat/ }).first().waitFor({ timeout: 15_000 }).catch(() => {})
  say((await inn.page.getByRole('button', { name: /^Chat/ }).count()) > 0, 'the Chat button is on the dashboard')
  await inn.page.getByText(/shares your location/i).first().waitFor({ timeout: 10_000 }).catch(() => {})
  say((await inn.page.getByText(/shares your location/i).count()) > 0, 'the location notice is shown')
  say(await inn.page.evaluate(() => !!document.querySelector('link[rel="manifest"]')), '"install as app" is offered (manifest link)')
  await inn.page.goto(`${base}/chat`)
  await inn.page.getByLabel('New chat').waitFor({ timeout: 30_000 }).catch(() => {})
  say((await inn.page.getByLabel('New chat').count()) > 0, 'the chat screen opens')
  await inn.page.waitForFunction(() => document.documentElement.dataset.chat === 'online', null, { timeout: 30_000 }).catch(() => {})
  say((await inn.page.evaluate(() => document.documentElement.dataset.chat)) === 'online', 'the live connection is on')
  say(inn.errors.length === 0, `no errors on the page${inn.errors.length ? ': ' + inn.errors.slice(0, 3).join(' | ') : ''}`)

  // ── adding a person to the list ─────────────────────────────────────────────────
  console.log('\nAdding the first person to the list:')
  await setting('pilot_employees', [...new Set([...listWas, ONE.id, TWO.id])])
  await out.page.reload()
  await out.page.getByRole('button', { name: /^Chat/ }).first().waitFor({ timeout: 15_000 }).catch(() => {})
  say((await out.page.getByRole('button', { name: /^Chat/ }).count()) > 0, 'after a reload they have the Chat button')
  await out.page.goto(`${base}/chat`)
  await out.page.getByLabel('New chat').waitFor({ timeout: 30_000 }).catch(() => {})
  say((await out.page.getByLabel('New chat').count()) > 0, 'and their chat screen opens')

  // ── taking them off again while their Hub is open ───────────────────────────────
  console.log('\nTaking them off the list again:')
  await setting('pilot_employees', [...new Set([...listWas.filter((x) => x !== TWO.id), ONE.id])])
  await out.page.reload()
  await out.page.waitForURL('**/dashboard', { timeout: 15_000 }).catch(() => {})
  say(/\/dashboard$/.test(out.page.url()), 'after a reload the chat screen sends them back to the dashboard')
  await out.page.waitForTimeout(1500)
  say((await out.page.getByRole('button', { name: /^Chat/ }).count()) === 0, 'and the Chat button is gone')
} finally {
  await setting('pilot_employees', listWas)
  await setting('access', accessWas)
  await browser.close()
}
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nTHE LOCK WORKS')
process.exit(failed ? 1 : 0)
