// Checks a Vercel preview of the chat branch from a real browser, the way a phone would use it.
//   1. node scripts/chat/test-logins.mjs
//   2. node scripts/chat/preview-check.mjs "<preview link, with ?_vercel_share=… if the preview is protected>"
//   3. node scripts/chat/test-logins.mjs --off
// The link is given on the command line and never written to a file.
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const link = process.argv[2]
if (!link) {
  console.error('give the preview link')
  process.exit(2)
}
const origin = new URL(link).origin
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
const note = (what) => console.log(`     ${what}`)

const browser = await chromium.launch()
// a phone-sized screen, with location allowed and placed at no particular site
const context = await browser.newContext({ viewport: { width: 390, height: 800 }, permissions: ['geolocation'], geolocation: { latitude: 28.6, longitude: 77.2 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(e.message))
const refused = []
page.on('requestfailed', (r) => { if (/api\.hagerstone\.com/.test(r.url()) && !/ERR_ABORTED/.test(r.failure()?.errorText ?? '')) refused.push(`${r.method()} ${new URL(r.url()).pathname} ${r.failure()?.errorText ?? ''}`) })

await page.goto(link)
await page.goto(`${origin}/login`)
say(await page.locator('#email').isVisible().catch(() => false), 'the preview opens and shows the Hub login')
await page.locator('#email').fill('chat.test2@hagerstone.com')
await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
await page.locator('button[type=submit]').click()
await page.waitForURL('**/dashboard', { timeout: 30_000 }).catch(() => {})
say(/\/dashboard$/.test(page.url()), 'signing in with a Hub login works from this address')

const seen = (locator, ms = 15_000) => locator.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false)

say(await seen(page.getByRole('button', { name: /^Chat/ }).first()), 'the Chat button is there (chat is switched on in this preview)')
// the one-time location notice sits on top of the page until it is answered
const locationNotice = await seen(page.getByRole('button', { name: 'Allow location' }), 8000)
say(locationNotice, 'the location notice is shown before anything is shared')
if (locationNotice) await page.getByRole('button', { name: 'Allow location' }).click()

await page.goto(`${origin}/chat`)
const welcome = page.getByRole('dialog', { name: 'Welcome to Hagerstone Chat' })
if (await seen(welcome, 6000)) await welcome.getByRole('button', { name: 'I understand' }).click()
say(await seen(page.getByLabel('New chat')), 'the chat list opens')
const online = await page.waitForSelector('html[data-chat="online"]', { timeout: 15_000 }).then(() => true, () => false)
say(online, 'the live connection (instant messages) works from this address')

const manifest = await page.evaluate(async () => {
  const el = document.querySelector('link[rel="manifest"]')
  if (!el) return { link: false }
  const plain = await fetch(el.href, { credentials: 'omit', redirect: 'manual' }).then((r) => r.status || r.type, (e) => String(e))
  const withLogin = await fetch(el.href, { credentials: 'include' }).then((r) => `${r.status} ${r.headers.get('content-type') ?? ''}`, (e) => String(e))
  return { link: true, cross: el.getAttribute('crossorigin'), plain, withLogin }
})
say(manifest.link, 'the "install as app" file is linked')
note(`install file fetched the way the browser does it (no cookies): ${manifest.plain}; with cookies: ${manifest.withLogin}; crossorigin attribute: ${manifest.cross ?? 'none'}`)
const sw = await page.evaluate(async () => {
  for (let i = 0; i < 20; i++) {
    const regs = await navigator.serviceWorker.getRegistrations()
    if (regs.length) return regs[0].active?.state ?? regs[0].installing?.state ?? 'registered'
    await new Promise((r) => setTimeout(r, 500))
  }
  return null
})
say(!!sw, `the notification helper (service worker) installs${sw ? ` (${sw})` : ''}`)
await page.waitForTimeout(3000)
say(refused.length === 0, `the server accepts requests from this address${refused.length ? ': ' + [...new Set(refused)].slice(0, 4).join(' | ') : ''}`)
say(pageErrors.length === 0, `no errors on the page${pageErrors.length ? ': ' + pageErrors.slice(0, 3).join(' | ') : ''}`)
await page.screenshot({ path: 'test-results/screens/preview-phone.png' })

await browser.close()
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nPREVIEW WORKS')
process.exit(failed ? 1 : 0)
