import { readFileSync } from 'node:fs'
import { expect, test, type Browser, type Page } from '@playwright/test'
import { setNotice, TEST_EMPLOYEES } from './notice'

// Voice calls between two people, in two real browsers against the live server and the
// live call server (LiveKit). Each browser has a pretend microphone that beeps, so the
// test can measure that sound really arrives on the other side.
//   npx playwright test e2e/call.e2e.ts

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2' }

async function server(path: string, init: { method: string; body?: unknown; prefer?: string }) {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${env.VITE_SUPABASE_URL}/rest/v1/${path}`, {
    method: init.method,
    headers: {
      apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      'Content-Profile': 'chat', 'Accept-Profile': 'chat', ...(init.prefer ? { Prefer: init.prefer } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  if (!res.ok) throw new Error(`${init.method} ${path.split('?')[0]}: ${res.status} ${await res.text()}`)
  return res
}
/** Earlier test calls would count towards "10 calls in 5 minutes". They are test rows only. */
const forgetTestCalls = () => server(`calls?caller_id=in.(${TEST_EMPLOYEES.join(',')})`, { method: 'DELETE' })
const setRingSeconds = (n: number) =>
  server('settings?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates', body: [{ key: 'call_ring_seconds', value: n }] })

async function signIn(browser: Browser, person: { email: string }, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport, permissions: ['microphone'] })
  await context.addInitScript(() => sessionStorage.setItem('hs.loc.hide', '1'))
  const page = await context.newPage()
  await page.goto('/login')
  await page.locator('#email').fill(person.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
  return { context, page }
}
const row = (page: Page, title: string) => page.getByRole('button').filter({ hasText: title }).first()
const online = (page: Page) => expect(page.locator('html[data-chat="online"]')).toHaveCount(1, { timeout: 30_000 })
const phase = (page: Page, p: string, timeout = 20_000) => expect(page.locator(`html[data-call="${p}"]`)).toHaveCount(1, { timeout })
const noCall = (page: Page, timeout = 20_000) => expect(page.locator('html[data-call]:not([data-call="idle"])')).toHaveCount(0, { timeout })

/** The loudest moment of the other person's voice over `ms`, 0 to 1. (The pretend microphone beeps once a second.) */
async function heard(page: Page, ms = 2600): Promise<number> {
  return page.evaluate(async (wait) => {
    const el = document.querySelector('audio[data-call-audio], video[data-call-audio]') as HTMLMediaElement | null
    const stream = el?.srcObject as MediaStream | null
    if (!el || !stream) return -1
    const ctx = new AudioContext()
    await ctx.resume()
    const an = ctx.createAnalyser()
    an.fftSize = 2048
    ctx.createMediaStreamSource(stream).connect(an)
    const buf = new Float32Array(an.fftSize)
    let peak = 0
    const until = performance.now() + wait
    while (performance.now() < until) {
      an.getFloatTimeDomainData(buf)
      for (const v of buf) peak = Math.max(peak, Math.abs(v))
      await new Promise((r) => setTimeout(r, 40))
    }
    await ctx.close()
    return peak
  }, ms)
}

async function openChats(a: Page, b: Page) {
  await a.goto('/chat')
  await expect(a.getByLabel('New chat')).toBeVisible({ timeout: 30_000 })
  await online(a)
  await row(a, TWO.name).click()
  await expect(a.getByTestId('call-button')).toBeVisible({ timeout: 20_000 })
  await online(b) // the person called is on the Hub dashboard, not in chat
}

test.describe.configure({ mode: 'serial' })
test.beforeAll(async () => {
  await setNotice(env, true)
  await forgetTestCalls()
  await setRingSeconds(45)
})
test.afterAll(async () => {
  await setRingSeconds(45)
  await forgetTestCalls()
})

test('a call: ring on any Hub page, accept, sound both ways, mute, make small, hang up', async ({ browser }) => {
  const a = await signIn(browser, ONE)
  const b = await signIn(browser, TWO, { width: 390, height: 844 }) // a phone
  try {
    await openChats(a.page, b.page)

    const t0 = Date.now()
    await a.page.getByTestId('call-button').click()
    await phase(a.page, 'outgoing')
    await expect(a.page.getByTestId('call-status')).toHaveText('Calling…')
    await expect(a.page.getByTestId('call-name')).toHaveText(TWO.name)

    // it rings on the dashboard of the person called
    await phase(b.page, 'incoming')
    const ringMs = Date.now() - t0
    await expect(b.page.getByTestId('call-name')).toHaveText(ONE.name)
    await expect(b.page.getByTestId('call-status')).toHaveText('Incoming voice call')
    await b.page.screenshot({ path: 'test-results/call-1-incoming-phone.png' })

    const t1 = Date.now()
    await b.page.getByTestId('call-accept').click()
    await phase(a.page, 'active')
    await phase(b.page, 'active')
    // the timer only runs once the other person's voice is arriving
    await expect(a.page.getByTestId('call-status')).toHaveText(/^\d+:\d\d$/, { timeout: 20_000 })
    await expect(b.page.getByTestId('call-status')).toHaveText(/^\d+:\d\d$/, { timeout: 20_000 })
    const talkMs = Date.now() - t1
    console.log(`  rang on the other screen after ${ringMs} ms; voices connected ${talkMs} ms after Accept`)

    const [aHears, bHears] = await Promise.all([heard(a.page), heard(b.page)])
    console.log(`  sound level heard: caller ${aHears.toFixed(3)}, person called ${bHears.toFixed(3)}`)
    expect(aHears, 'the caller hears the other person').toBeGreaterThan(0.02)
    expect(bHears, 'the person called hears the caller').toBeGreaterThan(0.02)
    await a.page.screenshot({ path: 'test-results/call-2-talking-computer.png' })
    await b.page.screenshot({ path: 'test-results/call-3-talking-phone.png' })

    // mute: the other side hears nothing; unmute: sound is back
    await a.page.getByTestId('call-mute').click()
    await expect(a.page.getByText('Your microphone is off')).toBeVisible()
    await a.page.waitForTimeout(800)
    expect(await heard(b.page), 'a muted caller is not heard').toBeLessThan(0.01)
    await a.page.getByTestId('call-mute').click()
    await a.page.waitForTimeout(800)
    expect(await heard(b.page), 'an unmuted caller is heard again').toBeGreaterThan(0.02)

    // made small, the call goes on and the chat can be used
    await a.page.getByTestId('call-minimise').click()
    await expect(a.page.getByTestId('call-bar')).toBeVisible()
    await expect(a.page.getByLabel('Type a message')).toBeVisible()
    await a.page.screenshot({ path: 'test-results/call-4-small-bar.png' })
    expect(await heard(a.page, 1500), 'sound goes on while the call is small').toBeGreaterThan(0.02)
    await a.page.getByLabel('Back to the call').click()
    await expect(a.page.getByTestId('call-panel')).toBeVisible()

    // hang up
    await a.page.getByTestId('call-end').click()
    await noCall(a.page)
    await expect(b.page.getByTestId('call-status')).toHaveText('Call ended')
    await noCall(b.page)
    expect(await b.page.locator('audio[data-call-audio]').count(), 'no call sound element is left behind').toBe(0)

    // the chat shows the call, with its length
    const line = a.page.getByTestId('call-line').last()
    await expect(line).toHaveAttribute('data-outcome', 'completed')
    await expect(line).toContainText('Voice call')
    await expect(line).toContainText(/\d+:\d\d/)
    await a.page.screenshot({ path: 'test-results/call-5-line-in-chat.png' })
  } finally {
    await a.context.close()
    await b.context.close()
  }
})

test('on a phone: the call starts on the loudspeaker, the Speaker button moves it to the ear and back, sound keeps flowing', async ({ browser }) => {
  // This checks the Hub's part: which microphone the phone is asked for (on Android that is what
  // decides loudspeaker or earpiece). The real loudness can only be heard on a real phone.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, permissions: ['microphone'] })
  await context.addInitScript(() => {
    try { sessionStorage.setItem('hs.loc.hide', '1') } catch { /* blank page */ }
    // the pretend microphones get the names an Android phone gives them
    const md = navigator.mediaDevices
    const list = md.enumerateDevices.bind(md)
    const names = ['Speakerphone', 'Headset earpiece']
    const given: Record<string, string> = {}
    md.enumerateDevices = async () => {
      const all = await list()
      let n = 0
      return all.map((d) => {
        if (d.kind !== 'audioinput' || d.deviceId === 'default' || d.deviceId === 'communications' || n >= names.length) return d
        const label = names[n++]
        given[d.label] = label
        return { deviceId: d.deviceId, groupId: d.groupId, kind: d.kind, label, toJSON: () => ({}) } as MediaDeviceInfo
      })
    }
    const asked: string[] = []
    ;(window as unknown as { askedMics: string[] }).askedMics = asked
    const open = md.getUserMedia.bind(md)
    md.getUserMedia = async (c?: MediaStreamConstraints) => {
      const stream = await open(c)
      const track = stream.getAudioTracks()[0]
      if (track) asked.push(given[track.label] ?? track.label)
      return stream
    }
  })
  const phone = await context.newPage()
  const b = await signIn(browser, TWO)
  try {
    await phone.goto('/login')
    await phone.locator('#email').fill(ONE.email)
    await phone.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
    await phone.locator('button[type=submit]').click()
    await phone.waitForURL('**/dashboard', { timeout: 30_000 })
    await openChats(phone, b.page)

    await phone.getByTestId('call-button').click()
    await phase(b.page, 'incoming')
    const speaker = phone.getByTestId('call-speaker')
    await expect(speaker, 'a phone shows the Speaker button').toBeVisible()
    await expect(speaker, 'a call starts on the loudspeaker').toHaveAttribute('aria-pressed', 'true')
    await b.page.getByTestId('call-accept').click()
    await phase(phone, 'active')
    await expect(phone.getByTestId('call-status')).toHaveText(/^\d+:\d\d$/, { timeout: 20_000 })
    await phone.screenshot({ path: 'test-results/call-6-phone-speaker.png' })
    expect(await b.page.getByTestId('call-speaker').count(), 'a computer has no Speaker button').toBe(0)

    const micNow = () => phone.evaluate(() => (window as unknown as { askedMics: string[] }).askedMics.at(-1))
    expect(await micNow()).toBe('Speakerphone')
    expect(await heard(b.page), 'on loudspeaker the other person hears the phone').toBeGreaterThan(0.02)
    expect(await heard(phone), 'on loudspeaker the phone hears the other person').toBeGreaterThan(0.02)

    await speaker.click()
    await expect(speaker).toHaveAttribute('aria-pressed', 'false')
    await expect.poll(micNow).toBe('Headset earpiece')
    await phone.waitForTimeout(800)
    expect(await heard(b.page), 'at the ear the other person still hears the phone').toBeGreaterThan(0.02)
    expect(await heard(phone), 'at the ear the phone still hears the other person').toBeGreaterThan(0.02)

    // mute, then switch: the microphone must stay off on the new route
    await phone.getByTestId('call-mute').click()
    await speaker.click()
    await expect(speaker).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(micNow).toBe('Speakerphone')
    await phone.waitForTimeout(800)
    expect(await heard(b.page), 'still muted after switching the sound').toBeLessThan(0.01)
    await expect(b.page.getByTestId('call-other-muted')).toBeVisible()
    await phone.getByTestId('call-mute').click()
    await phone.waitForTimeout(800)
    expect(await heard(b.page), 'heard again after unmuting').toBeGreaterThan(0.02)
    await expect(b.page.getByTestId('call-other-muted')).toHaveCount(0)

    await phone.getByTestId('call-end').click()
    await noCall(phone)
    await noCall(b.page)
  } finally {
    await context.close()
    await b.context.close()
  }
})

test('declining a call', async ({ browser }) => {
  const a = await signIn(browser, ONE)
  const b = await signIn(browser, TWO)
  try {
    await openChats(a.page, b.page)
    await a.page.getByTestId('call-button').click()
    await phase(b.page, 'incoming')
    await b.page.getByTestId('call-decline').click()
    await noCall(b.page)
    await expect(a.page.getByTestId('call-status')).toHaveText('Call declined')
    await noCall(a.page)
    const line = a.page.getByTestId('call-line').last()
    await expect(line).toHaveAttribute('data-outcome', 'declined')
    await expect(line).toContainText('Declined')
  } finally {
    await a.context.close()
    await b.context.close()
  }
})

test('the caller gives up: the other person gets a missed call', async ({ browser }) => {
  const a = await signIn(browser, ONE)
  const b = await signIn(browser, TWO)
  try {
    await openChats(a.page, b.page)
    await b.page.goto('/chat')
    await expect(b.page.getByLabel('New chat')).toBeVisible({ timeout: 30_000 })
    await online(b.page)

    await a.page.getByTestId('call-button').click()
    await phase(b.page, 'incoming')
    await a.page.getByTestId('call-end').click()
    await noCall(a.page)
    await noCall(b.page) // it stops ringing

    // caller: "No answer"; person called: "Missed voice call", unread in the chat list
    const mine = a.page.getByTestId('call-line').last()
    await expect(mine).toHaveAttribute('data-outcome', 'missed')
    await expect(mine).toContainText('No answer')
    await expect(row(b.page, ONE.name)).toContainText('Missed voice call')
    await row(b.page, ONE.name).click()
    const theirs = b.page.getByTestId('call-line').last()
    await expect(theirs).toHaveAttribute('data-outcome', 'missed')
    await expect(theirs).toContainText('Missed voice call')
    await b.page.screenshot({ path: 'test-results/call-6-missed.png' })

    // calling back from the other side works straight away (nobody is left "busy")
    await expect(b.page.getByTestId('call-button')).toBeVisible()
    await b.page.getByTestId('call-button').click()
    await phase(a.page, 'incoming')
    await a.page.getByTestId('call-accept').click()
    await expect(a.page.getByTestId('call-status')).toHaveText(/^\d+:\d\d$/, { timeout: 20_000 })
    await b.page.getByTestId('call-end').click()
    await noCall(a.page)
    await noCall(b.page)
  } finally {
    await a.context.close()
    await b.context.close()
  }
})

test('nobody answers: the call stops by itself', async ({ browser }) => {
  const a = await signIn(browser, ONE)
  const b = await signIn(browser, TWO)
  try {
    await setRingSeconds(15) // the shortest ring the server allows, so the test does not wait 45 seconds
    await openChats(a.page, b.page)
    await a.page.getByTestId('call-button').click()
    await phase(b.page, 'incoming')
    await expect(a.page.getByTestId('call-status')).toHaveText('No answer', { timeout: 30_000 })
    await noCall(a.page)
    await noCall(b.page)
    await expect(a.page.getByTestId('call-line').last()).toHaveAttribute('data-outcome', 'missed')
  } finally {
    await setRingSeconds(45)
    await a.context.close()
    await b.context.close()
  }
})
