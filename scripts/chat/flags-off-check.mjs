// Proves that a Hub build with chat and location switched OFF (which is what production
// builds until VITE_CHAT_ENABLED / VITE_HUB_LOCATION are set on Vercel) shows staff nothing new.
//
//   1. node scripts/chat/test-logins.mjs
//   2. VITE_CHAT_ENABLED=false VITE_HUB_LOCATION=false npx vite build --outDir <folder> --emptyOutDir
//   3. npx vite preview --outDir <folder> --port 4173 --strictPort
//   4. node scripts/chat/flags-off-check.mjs http://localhost:4173
//   5. node scripts/chat/test-logins.mjs --off
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const base = process.argv[2] ?? 'http://localhost:4173'
const env = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}

let failed = 0
const say = (ok, what) => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
}

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
const page = await context.newPage()

// everything the page asks the server for, to see whether chat or location is ever touched
const chatCalls = []
const sockets = []
page.on('request', (r) => {
  const h = r.headers()
  if (h['content-profile'] === 'chat' || h['accept-profile'] === 'chat' || /location-ping|chat-push|\/sw\.js|manifest\.webmanifest|version\.json/.test(r.url())) chatCalls.push(r.url().replace(/\?.*/, ''))
})
page.on('websocket', (ws) => {
  ws.on('framesent', (f) => { if (typeof f.payload === 'string' && f.payload.includes('chat:user')) sockets.push('chat channel joined') })
})
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))

await page.goto(`${base}/login`)
await page.locator('#email').fill('chat.test2@hagerstone.com')
await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
await page.locator('button[type=submit]').click()
await page.waitForURL('**/dashboard', { timeout: 30_000 })
say(true, 'sign-in works and lands on the dashboard')

await page.waitForTimeout(4000) // time for anything in the background to start
say((await page.getByRole('button', { name: /^Chat/ }).count()) === 0, 'no Chat button on the dashboard')
say((await page.getByText(/shares your location/i).count()) === 0, 'no location notice')
say((await page.evaluate(() => !document.querySelector('link[rel="manifest"]'))), 'no "install as app" offer (no manifest link)')
say((await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)) === 0, 'no service worker is installed')

await page.goto(`${base}/chat`)
await page.waitForURL('**/dashboard', { timeout: 15_000 }).catch(() => {})
say(/\/dashboard$/.test(page.url()), `typing the /chat address by hand goes back to the dashboard (${new URL(page.url()).pathname})`)
await page.waitForTimeout(2000)

say(chatCalls.length === 0, `the browser never contacts chat, location or the app files${chatCalls.length ? ': ' + [...new Set(chatCalls)].join(', ') : ''}`)
say(sockets.length === 0, 'no live chat connection is opened')

const t0 = Date.now()
await page.getByRole('button', { name: 'Sign out' }).first().click()
await page.waitForURL('**/login', { timeout: 15_000 })
const ms = Date.now() - t0
say(ms < 3000, `sign-out is quick (${ms} ms)`)

// sign in again in the same tab: the case the sign-in fix in useAuth.ts is for
await page.locator('#email').fill('chat.test2@hagerstone.com')
await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
await page.locator('button[type=submit]').click()
await page.waitForURL('**/dashboard', { timeout: 30_000 }).catch(() => {})
say(/\/dashboard$/.test(page.url()), 'signing in again in the same tab works first time')
say(pageErrors.length === 0, `no errors on the page${pageErrors.length ? ': ' + pageErrors.slice(0, 3).join(' | ') : ''}`)

await browser.close()
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nFLAGS-OFF BUILD: NOTHING NEW IS VISIBLE')
process.exit(failed ? 1 : 0)
