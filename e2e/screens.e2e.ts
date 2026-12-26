import { mkdirSync, readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { expect, test, type Browser, type Page } from '@playwright/test'

// Screen sizes and the newest features, in a real browser against the live server.
//   * every common phone, tablet and laptop size: nothing may stick out of the screen sideways,
//     the message box must sit inside the screen, long words must wrap, panels must fit
//   * emoji panel, my profile photo, group photo
// Screenshots go to test-results/screens/sizes/.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2' }
const GROUP = 'E2E test group'
const SHOTS = 'test-results/screens/sizes'
mkdirSync(SHOTS, { recursive: true })

const SIZES = [
  { name: 'small-phone-320x568', width: 320, height: 568, phone: true },
  { name: 'android-360x640', width: 360, height: 640, phone: true },
  { name: 'android-360x800', width: 360, height: 800, phone: true },
  { name: 'iphone-390x844', width: 390, height: 844, phone: true },
  { name: 'big-android-412x915', width: 412, height: 915, phone: true },
  { name: 'phone-sideways-844x390', width: 844, height: 390, phone: false },
  { name: 'tablet-768x1024', width: 768, height: 1024, phone: false },
  { name: 'tablet-sideways-1024x768', width: 1024, height: 768, phone: false },
  { name: 'laptop-1366x768', width: 1366, height: 768, phone: false },
  { name: 'desktop-1920x1080', width: 1920, height: 1080, phone: false },
]

async function signIn(browser: Browser, person: { email: string }, viewport: { width: number; height: number }, phone = false) {
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, deviceScaleFactor: phone ? 2 : 1 })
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
const row = (page: Page, title: string) => page.getByRole('button').filter({ hasText: title }).first()

/** Nothing may be wider than the screen (that is what makes a page slide sideways on a phone). */
async function noSidewaysScroll(page: Page, where: string) {
  const { doc, win } = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }))
  expect(doc, `${where}: page is wider than the screen`).toBeLessThanOrEqual(win + 1)
}
async function inside(page: Page, box: { x: number; y: number; width: number; height: number } | null, where: string) {
  const vp = page.viewportSize()!
  expect(box, `${where}: not on screen`).toBeTruthy()
  expect(box!.x, `${where}: sticks out on the left`).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width, `${where}: sticks out on the right`).toBeLessThanOrEqual(vp.width + 1)
  expect(box!.y + box!.height, `${where}: below the screen`).toBeLessThanOrEqual(vp.height + 1)
}

async function welcomeAway(page: Page) {
  const welcome = page.getByRole('dialog', { name: 'Welcome to Hagerstone Chat' })
  await page.getByLabel('New chat').or(welcome).first().waitFor({ timeout: 30_000 })
  if (await welcome.isVisible()) await welcome.getByRole('button', { name: 'I understand' }).click()
}

test.describe.configure({ mode: 'serial' })

for (const size of SIZES) {
  test(`fits the screen: ${size.name}`, async ({ browser }) => {
    const { context, page } = await signIn(browser, ONE, { width: size.width, height: size.height }, size.phone)
    try {
      await noSidewaysScroll(page, 'Hub home')
      await page.goto('/chat')
      await welcomeAway(page)
      await expect(page.getByLabel('New chat')).toBeVisible()
      await noSidewaysScroll(page, 'chat list')
      await page.screenshot({ path: `${SHOTS}/${size.name}-1-list.png` })

      await row(page, TWO.name).click()
      await expect(composer(page)).toBeVisible()
      await expect(page.getByTestId('chat-message').last()).toBeVisible()
      await noSidewaysScroll(page, 'open chat')
      await inside(page, await composer(page).boundingBox(), 'message box')

      // one very long word and a long link must wrap inside the bubble
      const long = `LONGWORD${'W'.repeat(180)} https://example.com/${'path/'.repeat(30)}end ${size.name}`
      await composer(page).fill(long)
      // on a phone Enter makes a new line (as in WhatsApp); the round button sends
      if (size.phone) await page.getByLabel('Send', { exact: true }).click()
      else await composer(page).press('Enter')
      const bubble = page.getByTestId('chat-message').filter({ hasText: size.name }).last()
      await expect(bubble).toBeVisible()
      await page.waitForTimeout(300)
      await inside(page, await bubble.boundingBox().then((b) => (b ? { ...b, height: 0, y: 0 } : b)), 'long message bubble')
      await noSidewaysScroll(page, 'chat with a very long word')

      // the actions of a message (long press / right click) must fit as well
      await bubble.click({ button: 'right' })
      const menu = page.getByRole('dialog').last()
      await expect(menu).toBeVisible()
      await inside(page, await menu.boundingBox(), 'message actions')
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)

      // a tall message being typed must not push the box off the screen
      await composer(page).fill(Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join('\n'))
      await page.waitForTimeout(200)
      await inside(page, await composer(page).boundingBox(), 'message box with 14 lines')
      await composer(page).fill('')

      // emoji panel
      await page.getByLabel('Emoji', { exact: true }).click()
      const panel = page.getByTestId('emoji-panel')
      await expect(panel).toBeVisible()
      await inside(page, await panel.boundingBox(), 'emoji panel')
      await inside(page, await composer(page).boundingBox(), 'message box with the emoji panel open')
      await noSidewaysScroll(page, 'emoji panel open')
      await page.screenshot({ path: `${SHOTS}/${size.name}-2-chat-emoji.png` })
      await page.getByLabel('Close emoji').click()
      await expect(panel).toHaveCount(0)

      // chat details
      await page.getByLabel('Chat details').click()
      await page.waitForTimeout(400)
      await noSidewaysScroll(page, 'chat details')
      await page.screenshot({ path: `${SHOTS}/${size.name}-3-details.png` })
      await page.getByLabel('Close').first().click()

      // new chat picker
      if (size.phone) await page.getByLabel('Back to chats').click()
      await page.getByLabel('New chat').click()
      const picker = page.getByRole('dialog')
      await expect(page.getByLabel('Search people')).toBeVisible()
      await inside(page, await picker.boundingBox(), 'new chat window')
      await noSidewaysScroll(page, 'new chat window')
      await page.keyboard.press('Escape')

      // my profile
      await page.getByLabel('More').click()
      await page.getByRole('menuitem', { name: 'My profile' }).click()
      const profile = page.getByRole('dialog', { name: 'My profile' })
      await expect(profile).toBeVisible()
      await inside(page, await profile.boundingBox(), 'my profile window')
      await page.screenshot({ path: `${SHOTS}/${size.name}-4-profile.png` })
      await page.keyboard.press('Escape')

      // chat admin screen (this test person is a chat admin)
      const admin = page.getByLabel('Chat admin')
      if (await admin.count()) {
        await admin.click()
        await page.waitForTimeout(600)
        await noSidewaysScroll(page, 'chat admin')
        await page.screenshot({ path: `${SHOTS}/${size.name}-5-admin.png` })
      }
    } finally {
      await context.close()
    }
  })
}

// ── the newest features ─────────────────────────────────────────────────────────
function crc(buf: Buffer) {
  let c = ~0
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) }
  return ~c >>> 0
}
function makePng(width: number, height: number, rgb: [number, number, number]) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    const at = y * (width * 3 + 1)
    for (let x = 0; x < width; x++) { raw[at + 1 + x * 3] = rgb[0]; raw[at + 2 + x * 3] = (rgb[1] + y) & 255; raw[at + 3 + x * 3] = rgb[2] }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

test('emoji panel: pick emoji into the message, and they arrive', async ({ browser }) => {
  const a = await signIn(browser, ONE, { width: 1280, height: 800 })
  const b = await signIn(browser, TWO, { width: 390, height: 844 }, true)
  try {
    await a.page.goto('/chat'); await welcomeAway(a.page)
    await b.page.goto('/chat'); await welcomeAway(b.page)
    await row(a.page, TWO.name).click()
    await row(b.page, ONE.name).click()
    // The earlier tests left unread messages here, and a chat opens at the first unread one:
    // go to the newest, where a new message shows as it arrives.
    await expect(composer(b.page)).toBeVisible()
    await b.page.waitForTimeout(800)
    const latest = b.page.getByLabel('Go to latest message')
    if (await latest.isVisible()) await latest.click()
    await expect(latest).toHaveCount(0)
    const mark = `emoji ${Date.now()}`
    await composer(a.page).fill(mark + ' ')
    await a.page.getByLabel('Emoji', { exact: true }).click()
    await a.page.getByLabel('Emoji 😀', { exact: true }).click()
    await a.page.getByRole('tab', { name: 'Hands and people' }).click()
    await a.page.getByLabel('Emoji 👍', { exact: true }).first().click()
    await expect(composer(a.page)).toHaveValue(`${mark} 😀👍`)
    await composer(a.page).press('Enter')
    await expect(b.page.getByTestId('chat-message').filter({ hasText: `${mark} 😀👍` })).toBeVisible({ timeout: 5_000 })
    // the panel remembers what was used
    await expect(a.page.getByRole('tab', { name: 'Recently used' })).toBeVisible()
  } finally {
    await a.context.close(); await b.context.close()
  }
})

test('my profile: set a photo and an about line, the other person sees the photo, then remove it', async ({ browser }) => {
  const a = await signIn(browser, ONE, { width: 1280, height: 800 })
  const b = await signIn(browser, TWO, { width: 1280, height: 800 })
  try {
    await a.page.goto('/chat'); await welcomeAway(a.page)
    await a.page.getByLabel('More').click()
    await a.page.getByRole('menuitem', { name: 'My profile' }).click()
    const dialog = a.page.getByRole('dialog', { name: 'My profile' })
    await dialog.getByTestId('pick-profile-photo').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: makePng(900, 600, [30, 120, 200]) })
    await expect(a.page.getByText('Photo updated')).toBeVisible({ timeout: 15_000 })
    await expect(dialog.getByTestId('avatar-photo')).toBeVisible()
    const natural = await dialog.getByTestId('avatar-photo').evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])
    expect(natural, 'the photo is stored as a small square').toEqual([320, 320])

    // the other person sees it in the chat list
    await b.page.goto('/chat'); await welcomeAway(b.page)
    await expect(row(b.page, ONE.name).getByTestId('avatar-photo')).toBeVisible({ timeout: 15_000 })
    await b.page.screenshot({ path: `${SHOTS}/feature-profile-photo-seen-by-other.png` })

    await dialog.getByRole('button', { name: 'Remove photo' }).click()
    await expect(a.page.getByText('Photo removed')).toBeVisible({ timeout: 15_000 })
    await expect(dialog.getByTestId('avatar-photo')).toHaveCount(0)
  } finally {
    await a.context.close(); await b.context.close()
  }
})

test('group photo: an admin sets it, a member sees it and cannot change it', async ({ browser }) => {
  const a = await signIn(browser, ONE, { width: 1280, height: 800 })
  const b = await signIn(browser, TWO, { width: 1280, height: 800 })
  try {
    await a.page.goto('/chat'); await welcomeAway(a.page)
    await row(a.page, GROUP).click()
    await a.page.getByLabel('Chat details').click()
    await a.page.getByTestId('pick-group-photo').setInputFiles({ name: 'site.png', mimeType: 'image/png', buffer: makePng(640, 640, [200, 90, 40]) })
    await expect(a.page.getByText('Group photo updated')).toBeVisible({ timeout: 15_000 })

    await b.page.goto('/chat'); await welcomeAway(b.page)
    await expect(row(b.page, GROUP).getByTestId('avatar-photo')).toBeVisible({ timeout: 15_000 })
    await row(b.page, GROUP).click()
    await b.page.getByLabel('Chat details').click()
    await expect(b.page.getByRole('heading', { name: 'Group info' })).toBeVisible()
    await expect(b.page.getByTestId('pick-group-photo')).toHaveCount(0)
    await expect(b.page.getByLabel('Change group photo')).toHaveCount(0)

    await a.page.getByRole('button', { name: 'Remove photo' }).click()
    await expect(a.page.getByText('Group photo removed')).toBeVisible({ timeout: 15_000 })
  } finally {
    await a.context.close(); await b.context.close()
  }
})

test('media, links and docs: every photo, document and link of a chat in one place', async ({ browser }) => {
  const a = await signIn(browser, ONE, { width: 1280, height: 800 })
  const b = await signIn(browser, TWO, { width: 390, height: 844 }, true)
  try {
    await a.page.goto('/chat'); await welcomeAway(a.page)
    await row(a.page, TWO.name).click()
    const mark = `gallery ${Date.now()}`
    await a.page.getByTestId('pick-media').setInputFiles({ name: 'gallery.png', mimeType: 'image/png', buffer: makePng(800, 600, [60, 160, 90]) })
    await a.page.getByLabel('Caption').fill(mark)
    await a.page.getByRole('button', { name: 'Send files' }).click()
    await expect(a.page.getByTestId('chat-message').filter({ hasText: mark })).toBeVisible({ timeout: 20_000 })
    await composer(a.page).fill(`see https://example.com/${mark.replace(' ', '-')}`)
    await composer(a.page).press('Enter')

    // the other person, on a phone
    await b.page.goto('/chat'); await welcomeAway(b.page)
    await row(b.page, ONE.name).click()
    await expect(b.page.getByTestId('chat-message').filter({ hasText: mark }).first()).toBeVisible({ timeout: 20_000 })
    await b.page.getByLabel('Chat details').click()
    await b.page.getByRole('button', { name: 'Media, links and docs' }).click()
    const gallery = b.page.getByTestId('media-gallery')
    await expect(gallery).toBeVisible()
    await expect(gallery.getByTestId('gallery-tile').first()).toBeVisible({ timeout: 15_000 })
    await noSidewaysScroll(b.page, 'gallery')
    await b.page.screenshot({ path: `${SHOTS}/feature-gallery-media.png` })
    await gallery.getByTestId('gallery-tile').first().click()
    await expect(b.page.getByRole('dialog', { name: 'Photo' })).toBeVisible()
    await expect(b.page.getByTestId('chat-viewer-image')).toBeVisible({ timeout: 15_000 })
    await b.page.getByRole('dialog', { name: 'Photo' }).getByLabel('Close').click()

    await gallery.getByRole('tab', { name: 'Docs' }).click()
    await expect(gallery.getByText(/\.pdf|Voice message/).first()).toBeVisible({ timeout: 15_000 })
    await gallery.getByRole('tab', { name: 'Links' }).click()
    await expect(gallery.getByRole('link', { name: new RegExp(mark.replace(' ', '-')) })).toBeVisible({ timeout: 15_000 })
    await b.page.screenshot({ path: `${SHOTS}/feature-gallery-links.png` })
    await gallery.getByLabel('Back').click()
    await expect(b.page.getByRole('heading', { name: 'Contact info' })).toBeVisible()
  } finally {
    await a.context.close(); await b.context.close()
  }
})
