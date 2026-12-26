import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { setNotice } from './notice'

// Two real browsers, two test people, the live server. What a person would do by hand:
// open chat from the Hub, message each other, watch the ticks, edit, delete, lose the
// network mid-send, use a group with an @mention, and use it on a phone-sized screen.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2' }
const GROUP = 'E2E test group'
const stamp = new Date().toISOString().slice(5, 19).replace('T', ' ')

test.describe.configure({ mode: 'serial' })

let ctx1: BrowserContext
let ctx2: BrowserContext
let p1: Page
let p2: Page

async function signIn(browser: Browser, person: { email: string }, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport, permissions: ['microphone'] })
  // The one-time location notice has its own test (location.e2e.ts); keep it out of the way here.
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
const tick = (b: Locator, label: string) => b.locator(`svg[aria-label="${label}"]`)

async function send(page: Page, text: string) {
  await composer(page).fill(text)
  await composer(page).press('Enter')
}

test.beforeAll(async ({ browser }) => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await setNotice(env, false) // both people see the first-run notice again
  ;({ context: ctx1, page: p1 } = await signIn(browser, ONE))
  ;({ context: ctx2, page: p2 } = await signIn(browser, TWO))
})

test.afterAll(async () => {
  await ctx1?.close()
  await ctx2?.close()
})

test('chat opens from the Hub with no second login', async () => {
  await p1.getByRole('button', { name: /^Chat/ }).first().click()
  await expect(p1).toHaveURL(/\/chat$/)

  // The very first time: what kind of place this is. It has to be accepted, once.
  const welcome = p1.getByRole('dialog', { name: 'Welcome to Hagerstone Chat' })
  await expect(welcome).toBeVisible()
  await expect(welcome.getByText('company record')).toBeVisible()
  await p1.screenshot({ path: 'test-results/screens/welcome-notice.png' })
  await p1.keyboard.press('Escape')
  await expect(welcome).toBeVisible() // cannot be skipped
  await welcome.getByRole('button', { name: 'I understand' }).click()
  await expect(welcome).toHaveCount(0)
  await p1.reload()
  await expect(p1.getByLabel('New chat')).toBeVisible()
  await expect(welcome).toHaveCount(0) // remembered on the server, not asked again

  await expect(p1.getByRole('heading', { name: 'Hagerstone Chat' })).toBeVisible()
  await expect(p1.getByLabel('New chat')).toBeVisible()
})

test('a message arrives instantly and the ticks go grey, double grey, blue', async () => {
  await p2.goto('/chat')
  await p2.getByRole('dialog', { name: 'Welcome to Hagerstone Chat' }).getByRole('button', { name: 'I understand' }).click()
  await expect(p2.getByLabel('New chat')).toBeVisible()

  await p1.getByLabel('New chat').click()
  await p1.getByLabel('Search people').fill(TWO.name)
  await p1.getByRole('dialog').getByRole('button').filter({ hasText: TWO.name }).click()
  await expect(p1).toHaveURL(/\/chat\/[0-9a-f-]{36}$/)

  const text = `hello ${stamp}`
  const sentAt = Date.now()
  await send(p1, text)
  await expect(bubble(p1, text)).toBeVisible()

  // Person 2 is on the chat list, not inside the chat: sees it there, unread.
  const listRow = row(p2, ONE.name)
  await expect(listRow).toContainText(text, { timeout: 5_000 })
  console.log(`   delivered to the other browser in ${Date.now() - sentAt} ms (includes typing and rendering)`)
  await expect(listRow.locator('[aria-label$=" unread"]')).toBeVisible()

  // Reached the other device but not opened: two grey ticks.
  await expect(tick(bubble(p1, text), 'Delivered')).toBeVisible()

  // Opened: two blue ticks, and the unread badge is gone.
  await listRow.click()
  await expect(bubble(p2, text)).toBeVisible()
  await expect(tick(bubble(p1, text), 'Read')).toBeVisible()
  await expect(row(p2, ONE.name).locator('[aria-label$=" unread"]')).toHaveCount(0)
})

test('a reply shows the quoted message and arrives on the other side', async () => {
  const text = `hello ${stamp}`
  await bubble(p2, text).click({ button: 'right' })
  await p2.getByRole('button', { name: 'Reply', exact: true }).click()
  await send(p2, `reply ${stamp}`)
  const reply = bubble(p1, `reply ${stamp}`)
  await expect(reply).toBeVisible({ timeout: 5_000 })
  await expect(reply).toContainText(text) // the quote
})

test('typing shows on the other side', async () => {
  await composer(p2).pressSequentially('thinking', { delay: 40 })
  await expect(p1.getByText('typing…')).toBeVisible({ timeout: 5_000 })
  await composer(p2).fill('')
})

test('a reaction appears for both people', async () => {
  await bubble(p2, `hello ${stamp}`).first().click({ button: 'right' })
  await p2.getByLabel('React 👍').click()
  await expect(bubble(p1, `hello ${stamp}`).first().getByLabel('Reactions')).toContainText('👍', { timeout: 5_000 })
})

test('editing a message updates it for the other person and marks it Edited', async () => {
  await bubble(p1, `hello ${stamp}`).first().click({ button: 'right' })
  await p1.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(composer(p1)).toHaveValue(`hello ${stamp}`)
  await composer(p1).fill(`hello edited ${stamp}`)
  await p1.getByLabel('Save edit').click()
  const edited = bubble(p2, `hello edited ${stamp}`).first()
  await expect(edited).toBeVisible({ timeout: 5_000 })
  await expect(edited).toContainText('Edited')
})

test('delete for everyone removes the text on both sides', async () => {
  await send(p1, `to delete ${stamp}`)
  await expect(bubble(p2, `to delete ${stamp}`)).toBeVisible({ timeout: 5_000 })
  await bubble(p1, `to delete ${stamp}`).click({ button: 'right' })
  await p1.getByRole('button', { name: 'Delete', exact: true }).click()
  await p1.getByRole('button', { name: 'Delete for everyone' }).click()
  await expect(bubble(p2, `to delete ${stamp}`)).toHaveCount(0, { timeout: 5_000 })
  await expect(p2.getByText('This message was deleted').last()).toBeVisible()
  await expect(p1.getByText('You deleted this message').last()).toBeVisible()
})

test('a message typed with no network is kept and sent once when the network is back', async () => {
  const text = `offline ${stamp}`
  await ctx1.setOffline(true)
  await send(p1, text)
  await expect(tick(bubble(p1, text), 'Sending')).toBeVisible()
  await p1.waitForTimeout(3000) // long enough for a first failed try
  await expect(bubble(p2, text)).toHaveCount(0)

  await ctx1.setOffline(false)
  await expect(bubble(p2, text)).toHaveCount(1, { timeout: 45_000 })
  await expect(tick(bubble(p1, text), 'Sending')).toHaveCount(0, { timeout: 15_000 })
  await p2.waitForTimeout(3000) // any duplicate from a retry would have shown by now
  await expect(bubble(p2, text)).toHaveCount(1)
  await expect(bubble(p1, text)).toHaveCount(1)
})

test('messages survive a page reload in the right order', async () => {
  await p2.reload()
  await expect(bubble(p2, `offline ${stamp}`)).toBeVisible({ timeout: 15_000 })
  const texts = await p2.getByTestId('chat-message').allInnerTexts()
  const a = texts.findIndex((t) => t.includes(`hello edited ${stamp}`))
  const b = texts.findIndex((t) => t.includes(`reply ${stamp}`))
  const c = texts.findIndex((t) => t.includes(`offline ${stamp}`))
  expect(a).toBeGreaterThanOrEqual(0)
  expect(b).toBeGreaterThan(a)
  expect(c).toBeGreaterThan(b)
})

test('an admin makes a group in a few taps and an @mention flags the other person', async () => {
  await p2.goto('/chat')
  await p1.goto('/chat')
  await expect(p1.getByLabel('New chat')).toBeVisible()

  const existing = row(p1, GROUP)
  if (await existing.count()) {
    await existing.click()
  } else {
    await p1.getByLabel('New chat').click()
    await p1.getByRole('button', { name: 'New group' }).click()
    await p1.getByLabel('Search people').fill(TWO.name)
    await p1.getByRole('dialog').getByRole('button').filter({ hasText: TWO.name }).click()
    await p1.getByLabel('Next').click()
    await p1.getByPlaceholder(/For example/).fill(GROUP)
    await p1.getByRole('button', { name: 'Create group' }).click()
  }
  await expect(p1).toHaveURL(/\/chat\/[0-9a-f-]{36}$/)
  await expect(composer(p1)).toBeVisible()

  await composer(p1).pressSequentially('@Chat')
  await p1.getByRole('option').filter({ hasText: TWO.name }).click()
  await composer(p1).pressSequentially(`please check ${stamp}`)
  await composer(p1).press('Enter')
  await expect(bubble(p1, `please check ${stamp}`)).toBeVisible()

  const groupRow = row(p2, GROUP)
  await expect(groupRow).toContainText(`please check ${stamp}`, { timeout: 5_000 })
  await expect(groupRow.getByLabel('You were mentioned')).toBeVisible()
})

test('an ordinary member cannot make groups or open the admin screen', async () => {
  await expect(p2.getByLabel('Chat admin')).toHaveCount(0)
  await p2.getByLabel('New chat').click()
  await expect(p2.getByLabel('Search people')).toBeVisible()
  await expect(p2.getByRole('button', { name: 'New group' })).toHaveCount(0)
  await p2.keyboard.press('Escape')
})

test('on a phone the list and the chat are separate screens and Back works', async ({ browser }) => {
  const { context, page } = await signIn(browser, TWO, { width: 390, height: 844 })
  try {
    await page.goto('/chat')
    await expect(page.getByLabel('New chat')).toBeVisible()
    await expect(composer(page)).toHaveCount(0)
    await page.screenshot({ path: 'test-results/screens/phone-list.png' })

    await row(page, ONE.name).click()
    await expect(composer(page)).toBeVisible()
    await expect(page.getByLabel('New chat')).toHaveCount(0)

    await expect(page.getByTestId('chat-message').last()).toBeVisible()
    await page.waitForTimeout(400)
    await page.screenshot({ path: 'test-results/screens/phone-chat.png' })
    // The composer must sit inside the screen, not below it.
    const box = await composer(page).boundingBox()
    expect(box && box.y + box.height).toBeLessThanOrEqual(844)

    await page.getByLabel('Back to chats').click()
    await expect(page).toHaveURL(/\/chat$/)
    await expect(page.getByLabel('New chat')).toBeVisible()

    await row(page, ONE.name).click()
    await expect(composer(page)).toBeVisible()
    await page.goBack() // the phone's own back button
    await expect(page.getByLabel('New chat')).toBeVisible()
    await expect(page).toHaveURL(/\/chat$/)
  } finally {
    await context.close()
  }
})

test('the Hub dashboard shows the unread count on the Chat button', async () => {
  await p2.goto('/dashboard')
  const chatButton = p2.getByRole('button', { name: /^Chat/ }).first()
  await expect(chatButton).toBeVisible()
  // wait until this browser's live connection is up: a pop-up is only shown for a message that arrives live
  await expect(p2.locator('html[data-chat="online"]')).toHaveCount(1, { timeout: 15_000 })
  const unreadNow = async () => Number((await chatButton.locator('[aria-label$=" unread"]').getAttribute('aria-label').catch(() => null))?.split(' ')[0] ?? 0)
  const before = await unreadNow()
  await p1.goto('/chat')
  await row(p1, TWO.name).click()
  await send(p1, `badge ${stamp}`)
  await expect(p2.getByText(`badge ${stamp}`)).toBeVisible() // the pop-up
  await expect.poll(unreadNow, { message: 'the count on the Chat button went up by one' }).toBe(before + 1)
})

// The group "E2E long chat" holds 240 seeded messages ("long 001" … "long 240").
const LONG = 'E2E long chat'
const scroller = (page: Page) => page.locator('[data-virtuoso-scroller="true"]')
// The bottom edge is used because the top can change by design: the sender's name line
// goes away once an earlier message by the same person is loaded above.
const bottomEdge = async (l: Locator) => { const b = (await l.boundingBox())!; return b.y + b.height }

test('a long chat opens at the newest message and loads older ones without the view jumping', async () => {
  await p1.goto('/chat')
  await row(p1, LONG).click()
  // the newest message, whatever it is (later tests add to this chat on every run), is on screen
  const newest = p1.getByTestId('chat-message').last()
  await expect(newest).toBeVisible()
  await expect(newest).toBeInViewport()
  await expect(p1.getByLabel('Go to latest message')).toHaveCount(0)
  await expect(bubble(p1, 'long 001')).toHaveCount(0) // only the latest page is loaded
  await p1.waitForTimeout(500)
  await p1.screenshot({ path: 'test-results/screens/desktop-long-chat.png' })

  // Jump to the top of what is loaded (50 messages a page). The oldest loaded message is
  // then on screen. Older pages are slowed down (as on a weak network) so its place can be
  // noted before they arrive; once they have arrived it must be in exactly the same place.
  await p1.route('**/rest/v1/rpc/get_messages', async (route) => {
    const older = (route.request().postDataJSON() as { p_before_seq: number | null }).p_before_seq != null
    if (older) await new Promise((r) => setTimeout(r, 700))
    await route.continue().catch(() => {}) // the page may already have moved on
  })
  const moves: string[] = []
  for (let page = 0; page < 12; page++) {
    await scroller(p1).evaluate((el) => el.scrollTo({ top: 0 }))
    await p1.waitForTimeout(250)
    // The first message fully on screen is the oldest one loaded so far.
    const text = await p1.evaluate(() => {
      const box = document.querySelector('[data-virtuoso-scroller="true"]')!.getBoundingClientRect()
      for (const el of document.querySelectorAll('[data-testid="chat-message"]')) {
        const r = el.getBoundingClientRect()
        const found = r.top >= box.top && r.bottom <= box.bottom ? /long \d{3}/.exec(el.textContent ?? '') : null
        if (found) return found[0]
      }
      return ''
    })
    // Later tests add their own messages to this chat on every run, so the newest pages may hold
    // none of the seeded "long NNN" ones: let the older page arrive and look again.
    if (text === '') {
      await p1.waitForTimeout(1500)
      continue
    }
    if (text === 'long 001') break
    const older = `long ${String(Number(text.slice(5)) - 1).padStart(3, '0')}`
    const before = await bottomEdge(bubble(p1, text))
    await expect(bubble(p1, older)).toHaveCount(1, { timeout: 8_000 }) // the older page arrived
    await p1.waitForTimeout(600) // let the list settle
    await expect(bubble(p1, text), `"${text}" stayed in view after older messages loaded`).toBeInViewport()
    const after = await bottomEdge(bubble(p1, text))
    moves.push(`${text}: ${Math.round(after - before)}px`)
    expect(Math.abs(after - before), `"${text}" moved on screen when older messages loaded`).toBeLessThanOrEqual(1)
  }
  expect(moves.length, 'older pages were loaded').toBeGreaterThanOrEqual(4)
  console.log('      view movement while loading older pages → ' + moves.join(', '))
  await p1.unrouteAll({ behavior: 'wait' }) // let a slowed-down request finish before the next test
  await scroller(p1).evaluate((el) => el.scrollTo({ top: 0 }))
  await expect(bubble(p1, 'long 001')).toBeVisible({ timeout: 8_000 })
  await expect(p1.getByText('created group "E2E long chat"')).toBeVisible()

  await p1.getByLabel('Go to latest message').click()
  await expect(p1.getByLabel('Go to latest message')).toHaveCount(0) // at the bottom again
  await expect(bubble(p1, 'long 001')).toHaveCount(0)
})

test('new messages follow at the bottom and are counted while reading further up', async () => {
  await p2.goto('/chat')
  await row(p2, LONG).click()
  await expect(composer(p2)).toBeVisible()

  await send(p2, `live A ${stamp}`)
  await expect(bubble(p1, `live A ${stamp}`)).toBeInViewport({ timeout: 5_000 }) // followed

  await scroller(p1).evaluate((el) => el.scrollBy({ top: -1500 }))
  await expect(p1.getByLabel('Go to latest message')).toBeVisible()
  await send(p2, `live B ${stamp}`)
  await expect(p1.getByLabel('Go to latest message')).toContainText('1', { timeout: 5_000 })
  await expect(bubble(p1, `live B ${stamp}`)).not.toBeInViewport() // did not yank the reader down
  await p1.getByLabel('Go to latest message').click()
  await expect(bubble(p1, `live B ${stamp}`)).toBeInViewport()
  await expect(p1.getByLabel('Go to latest message')).toHaveCount(0)
})

test('group details open beside the chat and list the members', async () => {
  await p1.getByLabel('Chat details').click()
  await expect(p1.getByRole('heading', { name: 'Group info' })).toBeVisible()
  await expect(p1.getByText('2 members', { exact: true })).toBeVisible()
  await expect(p1.getByText('Group admin')).toBeVisible()
  await p1.screenshot({ path: 'test-results/screens/desktop-group-info.png' })
  await p1.getByLabel('Close').click()

  await p1.getByLabel('New chat').click()
  await expect(p1.getByLabel('Search people')).toBeVisible()
  await p1.screenshot({ path: 'test-results/screens/desktop-new-chat.png' })
  await p1.keyboard.press('Escape')
})

// ── photos, videos, documents ────────────────────────────────────────────────

/** A real picture made in memory (a colour gradient), big enough that the app has to shrink it. */
function makePng(width: number, height: number): Buffer {
  const table = new Uint32Array(256).map((_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE(crc(body))
    return Buffer.concat([head, body, tail])
  }
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = (x * 255 / width) | 0
      raw[row + 2 + x * 3] = (y * 255 / height) | 0
      raw[row + 3 + x * 3] = ((x * 7 + y * 13) % 256)
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

const media = (b: Locator) => b.getByTestId('chat-media')
let uploadedPath = ''

test('a photo is sent with a caption, arrives on the other side and opens on the whole screen', async () => {
  await p1.goto('/chat')
  await row(p1, TWO.name).click()
  await p2.goto('/chat')
  await row(p2, ONE.name).click()
  await expect(composer(p2)).toBeVisible()

  const caption = `site photo ${stamp}`
  const upload = p1.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/storage/v1/object/chat-media/'))
  await p1.getByTestId('pick-media').setInputFiles({ name: 'Site photo (tower B).png', mimeType: 'image/png', buffer: makePng(2400, 1800) })
  await expect(p1.getByRole('dialog', { name: 'Send files' })).toBeVisible()
  await p1.getByLabel('Caption').fill(caption)
  const t0 = Date.now()
  await p1.getByRole('button', { name: 'Send files' }).click()
  uploadedPath = decodeURIComponent(new URL((await upload).url()).pathname.split('/storage/v1/object/chat-media/')[1])

  // sender: on screen at once, then the ticks
  await expect(media(bubble(p1, caption))).toBeVisible()
  await expect(tick(bubble(p1, caption), 'Read')).toBeVisible({ timeout: 20_000 })

  // receiver: the bubble, then the real picture through a private link
  await expect(bubble(p2, caption)).toBeVisible({ timeout: 20_000 })
  console.log(`      photo reached the other person ${Date.now() - t0} ms after pressing send`)
  await expect(media(bubble(p2, caption))).toHaveAttribute('data-loaded', 'yes', { timeout: 20_000 })
  const size = await media(bubble(p2, caption)).locator('img[alt]').last().evaluate((el) => {
    const img = el as HTMLImageElement
    return { w: img.naturalWidth, h: img.naturalHeight }
  })
  expect(size, 'the 2400×1800 photo was shrunk to 1600 on the long side before upload').toEqual({ w: 1600, h: 1200 })
  await p2.waitForTimeout(300)
  await p2.screenshot({ path: 'test-results/screens/desktop-photo.png' })

  // whole screen, closed with Escape and with the back button
  await media(bubble(p2, caption)).click()
  await expect(p2.getByRole('dialog', { name: 'Photo' })).toBeVisible()
  await expect(p2.getByTestId('chat-viewer-image')).toBeVisible()
  await p2.keyboard.press('Escape')
  await expect(p2.getByRole('dialog', { name: 'Photo' })).toHaveCount(0)
  await media(bubble(p2, caption)).click()
  await expect(p2.getByRole('dialog', { name: 'Photo' })).toBeVisible()
  await p2.goBack()
  await expect(p2.getByRole('dialog', { name: 'Photo' })).toHaveCount(0)
  await expect(composer(p2), 'back closed the picture, not the chat').toBeVisible()
})

test('a document is sent and the other person can download it under its real name', async () => {
  const name = `BOQ rev ${stamp.replace(/[: ]/g, '-')}.pdf`
  const content = `%PDF-1.4 test document ${stamp}`
  await p1.getByTestId('pick-document').setInputFiles({ name, mimeType: 'application/pdf', buffer: Buffer.from(content) })
  await expect(p1.getByRole('dialog', { name: 'Send files' })).toBeVisible()
  await p1.getByRole('button', { name: 'Send files' }).click()

  const file = p2.getByTestId('chat-file').filter({ hasText: name })
  await expect(file).toBeVisible({ timeout: 20_000 })
  await expect(file).toContainText('PDF')
  const [download] = await Promise.all([p2.waitForEvent('download'), file.click()])
  expect(download.suggestedFilename()).toBe(name)
  expect(readFileSync(await download.path(), 'utf8')).toBe(content)
  await p2.screenshot({ path: 'test-results/screens/desktop-document.png' })
})

test('a program file is refused before anything is uploaded', async () => {
  await p1.getByTestId('pick-document').setInputFiles({ name: 'setup.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ not a real program') })
  await expect(p1.getByText('.exe files are not allowed')).toBeVisible()
  await expect(p1.getByRole('dialog', { name: 'Send files' })).toHaveCount(0)
})

test('files are private: no login, a public link or a chat you are not in all get refused', async () => {
  expect(uploadedPath, 'the photo test ran first').toMatch(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\/.+/)
  const base = `${env.VITE_SUPABASE_URL}/storage/v1/object`
  const anon = { apikey: env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${env.VITE_SUPABASE_ANON_KEY}` }
  const asVisitor = await p1.request.get(`${base}/authenticated/chat-media/${uploadedPath}`, { headers: anon })
  expect(asVisitor.status(), 'no login').toBeGreaterThanOrEqual(400)
  const asPublic = await p1.request.get(`${base}/public/chat-media/${uploadedPath}`)
  expect(asPublic.status(), 'public link').toBeGreaterThanOrEqual(400)

  // a signed-in person, but aiming at a chat that is not theirs
  const token = await p2.evaluate(() => {
    for (const k of Object.keys(localStorage)) {
      if (k.endsWith('-auth-token')) return (JSON.parse(localStorage.getItem(k)!) as { access_token: string }).access_token
    }
    return ''
  })
  expect(token).not.toBe('')
  const mine = { apikey: env.VITE_SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` }
  const stray = `${crypto.randomUUID()}/${crypto.randomUUID()}/x.png`
  const upload = await p2.request.post(`${base}/chat-media/${stray}`, { headers: { ...mine, 'Content-Type': 'image/png' }, data: makePng(4, 4) })
  expect(upload.status(), 'upload into a chat that is not mine').toBeGreaterThanOrEqual(400)
  // and the same person CAN open the file of their own chat
  const own = await p2.request.get(`${base}/authenticated/chat-media/${uploadedPath}`, { headers: mine })
  expect(own.status(), 'a member opens the file').toBe(200)
  // nobody can add a second file to a message that was already sent
  const [conv, msg] = uploadedPath.split('/')
  const extra = await p2.request.post(`${base}/chat-media/${conv}/${msg}/extra.png`, { headers: { ...mine, 'Content-Type': 'image/png' }, data: makePng(4, 4) })
  expect(extra.status(), 'adding a file to a sent message').toBeGreaterThanOrEqual(400)
})

test('a voice message is recorded, sent and plays for the other person', async () => {
  await p1.goto('/chat')
  await row(p1, TWO.name).click()
  await p2.goto('/chat')
  await row(p2, ONE.name).click()
  await expect(composer(p2)).toBeVisible()
  // The newest message on the other person's screen. (Counting voice notes would be wrong:
  // the list only keeps nearby messages drawn, so older ones drop out as the chat grows.)
  const newest = p2.locator('[data-msg-row]').last()
  await expect(newest).toBeVisible()
  await p2.waitForTimeout(500)
  const idBefore = (await newest.getAttribute('data-msg-row'))!

  // with nothing typed the round button is a microphone; typing turns it into Send
  await expect(p1.getByLabel('Record voice message')).toBeVisible()
  await composer(p1).fill('x')
  await expect(p1.getByLabel('Record voice message')).toHaveCount(0)
  await composer(p1).fill('')

  await p1.getByLabel('Record voice message').click()
  await expect(p1.getByRole('group', { name: 'Recording a voice message' })).toBeVisible()
  await p1.waitForTimeout(2300)
  await p1.screenshot({ path: 'test-results/screens/desktop-recording.png' })
  await p1.getByLabel('Send voice message').click()
  await expect(composer(p1), 'the message box is back after sending').toBeVisible()

  await expect(newest, 'a new message arrived').not.toHaveAttribute('data-msg-row', idBefore, { timeout: 20_000 })
  const idVoice = (await newest.getAttribute('data-msg-row'))!
  const note = newest.getByTestId('chat-audio')
  await expect(note, 'the new message is a voice note').toBeVisible()
  await expect(note.getByRole('slider', { name: 'Position' }), 'the voice note shows its waveform').toBeVisible()
  await expect(note).toContainText('0:02')
  await note.getByLabel('Play').click()
  await expect(note.getByLabel('Pause'), 'it is playing').toBeVisible({ timeout: 15_000 })
  await expect(note.getByLabel(/Playback speed/)).toBeVisible()
  await p2.screenshot({ path: 'test-results/screens/desktop-voice.png' })
  await expect(note.getByLabel('Play'), 'it played to the end').toBeVisible({ timeout: 15_000 })

  // deleting a recording sends nothing
  await p1.getByLabel('Record voice message').click()
  await p1.waitForTimeout(900)
  await p1.getByLabel('Delete recording').click()
  await expect(composer(p1)).toBeVisible()
  await p1.waitForTimeout(1500)
  await expect(newest, 'nothing new arrived').toHaveAttribute('data-msg-row', idVoice)
})
