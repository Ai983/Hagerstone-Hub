import { readFileSync } from 'node:fs'
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test'
import { setNotice } from './notice'

// "Hagerstone AI" in chat, by hand in a real browser: the button, the AI chat, what a
// person sees while the AI is switched off, and the superadmin's "Hagerstone AI" tab with
// the notes from the AI reading group chats.
//
// NO question reaches the AI here, so this file costs nothing: the AI stays switched off
// on the server the whole time. Only "do I have the AI" (ai_status / ai_open) and the
// reader's notes (admin_ai_reader / ai_note_mark) are answered by the test with pretend
// data. Real answers are checked by scripts/chat/ai-check.mjs, the server rules by
// supabase/sql/chat_93_ai_tests.sql and chat_94_ai_reader_tests.sql.

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const API = env.VITE_SUPABASE_URL
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1', id: '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f' }
const TWO = { name: 'Chat Test 2', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }
const stamp = new Date().toISOString().slice(5, 19).replace('T', ' ')

test.describe.configure({ mode: 'serial' })

let ctx: BrowserContext
let page: Page
let aiChat = ''
let allowed = false

async function server<T>(method: string, path: string, body?: unknown, prefer?: string): Promise<T> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${API}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      'Accept-Profile': 'chat', 'Content-Profile': 'chat', ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`)
  const text = await res.text()
  return (text ? JSON.parse(text) : null) as T
}

const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const sent = (route: Route) => (route.request().postDataJSON() ?? {}) as Record<string, unknown>

// ── the pretend notes of the reader ──────────────────────────────────────────
const marks: { id: number; status: string }[] = []
const note = (id: number, kind: string, summary: string, said: string, extra: Record<string, unknown> = {}) => ({
  id, kind, status: 'new', at: new Date().toISOString(), summary, due: null, new_state: null, confidence: 0.9,
  conversation_id: aiChat, chat: 'Site team', message_id: '00000000-0000-4000-8000-00000000000' + id,
  said, said_at: new Date().toISOString(), said_by: TWO.name, for_name: ONE.name, task_title: null, ...extra,
})
let notes: ReturnType<typeof note>[] = []
let reviewer = true

async function pretend(context: BrowserContext) {
  await context.route('**/rest/v1/rpc/ai_status', (route) =>
    allowed ? json(route, { allowed: true, conversation_id: aiChat }) : route.continue())
  await context.route('**/rest/v1/rpc/ai_open', (route) => json(route, aiChat))
  await context.route('**/rest/v1/rpc/admin_ai_reader', (route) => {
    const count = (s: string) => notes.filter((n) => n.status === s).length
    return json(route, {
      enabled: false,
      config: { model: 'claude-haiku-5-5', quiet_minutes: 3, digest_at: '18:30', show_to: [ONE.id], only_groups: ['11111111-0000-4000-8000-000000000001'] },
      reviewer,
      show_to: [{ id: ONE.id, name: ONE.name }],
      groups: 1,
      group_list: [{ id: '11111111-0000-4000-8000-000000000001', title: 'Site team' }, { id: '11111111-0000-4000-8000-000000000002', title: 'Procurement team' }],
      last_read_at: null,
      month: { reads: 40, spent_usd: 0.03 },
      counts: { new: count('new'), right: count('right'), wrong: count('wrong') },
      notes: reviewer ? notes : [],
    })
  })
  await context.route('**/rest/v1/rpc/ai_note_mark', (route) => {
    const body = sent(route)
    marks.push({ id: Number(body.p_id), status: String(body.p_status) })
    const hit = notes.find((n) => n.id === body.p_id)
    if (hit) hit.status = String(body.p_status)
    return json(route, null)
  })
}

test.beforeAll(async ({ browser }) => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await setNotice(env, true)
  const off = await server<{ key: string; value: unknown }[]>('GET', 'settings?key=in.(ai_enabled,ai_reader_enabled)&select=key,value')
  expect(off.every((s) => s.value === false), 'the AI must be switched off while this file runs').toBe(true)
  // the test login's own AI chat (made by scripts/chat/ai-check.mjs, or here)
  aiChat = await server<string>('POST', 'rpc/_ai_chat', { p_employee: ONE.id })
  expect(aiChat).toMatch(/^[0-9a-f-]{36}$/)
  notes = [
    note(1, 'task', 'Send the revised BOQ to the client', `${ONE.name}, please send the revised BOQ to the client by Friday`, { due: '2027-01-08' }),
    note(2, 'promise', 'Will share the site photos today', 'Ok, I will share the site photos today', { for_name: TWO.name }),
    note(3, 'unanswered', 'Which drawing revision to use for the ceiling', 'Which drawing revision should I use for the ceiling?'),
  ]

  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.addInitScript(() => sessionStorage.setItem('hs.loc.hide', '1'))
  await pretend(ctx)
  page = await ctx.newPage()
  await page.goto('/login')
  await page.locator('#email').fill(ONE.email)
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
})

test.afterAll(async () => {
  await ctx?.close()
})

test('a person who does not have the AI sees no AI button', async () => {
  await page.goto('/chat')
  await expect(page.getByLabel('New chat')).toBeVisible()
  await expect(page.getByLabel('Hagerstone AI')).toHaveCount(0)
})

test('a person who has it opens the AI chat with one tap; it takes typed questions and voice only', async () => {
  allowed = true
  await page.goto('/chat')
  await page.getByLabel('Hagerstone AI').click()
  await expect(page).toHaveURL(new RegExp(`/chat/${aiChat}$`))
  await expect(page.getByText('Answers from a live check of the company data')).toBeVisible()
  await expect(page.getByLabel('Ask a question')).toBeVisible()
  await expect(page.getByLabel('Attach')).toHaveCount(0)
  await expect(page.getByLabel('Record voice message')).toBeVisible()
  await page.screenshot({ path: 'test-results/screens/ai-chat.png' })
})

test('while the AI is switched off, a question gets a plain "switched off" line and costs nothing', async () => {
  const before = await server<{ id: number }[]>('GET', `ai_log?employee_id=eq.${ONE.id}&select=id&order=id.desc&limit=1`)
  const q = `How many people are on leave today? ${stamp}`
  await page.getByLabel('Ask a question').fill(q)
  await page.getByLabel('Send').click()
  await expect(page.getByTestId('chat-message').filter({ hasText: q })).toBeVisible()
  await expect(page.getByTestId('chat-message').filter({ hasText: 'Hagerstone AI is switched off right now.' }).last()).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId('ai-busy')).toHaveCount(0)
  const after = await server<{ id: number }[]>('GET', `ai_log?employee_id=eq.${ONE.id}&select=id&order=id.desc&limit=1`)
  expect(after[0]?.id ?? 0, 'no question was handed to the AI').toBe(before[0]?.id ?? 0)
})

test('when the server says the AI is off for me, the chat is closed for writing', async () => {
  allowed = false
  await page.reload()
  await expect(page.getByText('Hagerstone AI is switched off right now.').last()).toBeVisible()
  await expect(page.getByLabel('Ask a question')).toHaveCount(0)
})

test('superadmin: the "Hagerstone AI" tab shows the switch (off), the limits and the latest questions', async () => {
  await server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: 'superadmin' }, 'resolution=merge-duplicates')
  try {
    await page.goto('/chat')
    await page.getByLabel('Chat admin').click()
    const admin = page.getByRole('dialog')
    await admin.getByRole('tab', { name: 'Hagerstone AI' }).click()
    const tab = admin.getByTestId('ai-tab')
    await expect(tab.getByTestId('ai-switch')).not.toBeChecked()
    await expect(tab).toContainText('Monthly limit')
    await expect(tab.getByLabel('How careful')).toHaveValue('claude-opus-5-6')
    await expect(tab.getByLabel('Monthly limit (US dollars)')).toHaveValue('50')
    await expect(tab).toContainText('Latest questions')
    await page.screenshot({ path: 'test-results/screens/ai-admin.png' })

    // a limit that is not a number is refused before anything is saved
    await tab.getByLabel('Monthly limit (US dollars)').fill('lots')
    await tab.getByRole('button', { name: 'Save' }).first().click()
    await expect(page.getByText('Write the monthly limit in dollars and the questions per hour as whole numbers.')).toBeVisible()
    await tab.getByLabel('Monthly limit (US dollars)').fill('50')

    // ── the AI reading group chats (silent test) ──
    const reader = tab.getByTestId('ai-reader')
    await reader.scrollIntoViewIfNeeded()
    await expect(reader.getByTestId('ai-reader-switch')).not.toBeChecked()
    await expect(reader).toContainText('Groups it can read')
    await expect(reader.getByTestId('ai-reader-groups')).toContainText('Site team')
    await expect(reader.getByLabel('Read only this group').locator('option')).toHaveText(['Read only this group', 'Procurement team'])
    await expect(reader.getByTestId('ai-note-row')).toHaveCount(3)
    const first = reader.getByTestId('ai-note-row').filter({ hasText: 'Send the revised BOQ to the client' })
    await expect(first).toContainText('Work asked')
    await expect(first).toContainText(`for ${ONE.name}`)
    await expect(first).toContainText('by 8 Jan')
    await expect(first).toContainText(`${TWO.name}: ${ONE.name}, please send the revised BOQ`)
    await expect(reader.getByTestId('ai-note-row').filter({ hasText: 'Which drawing revision' })).toContainText('No answer for a day')
    await page.screenshot({ path: 'test-results/screens/ai-reader.png' })

    // marking a note right takes it off the "to check" list and counts it
    await first.getByRole('button', { name: 'Right' }).click()
    await expect(reader.getByTestId('ai-note-row')).toHaveCount(2)
    await expect(reader).toContainText('100% (1/1)')
    await reader.getByTestId('ai-note-row').filter({ hasText: 'site photos' }).getByRole('button', { name: 'Wrong' }).click()
    await expect(reader.getByTestId('ai-note-row')).toHaveCount(1)
    await expect(reader).toContainText('50% (1/2)')
    expect(marks).toEqual([{ id: 1, status: 'right' }, { id: 2, status: 'wrong' }])
    await reader.getByRole('button', { name: 'All', exact: true }).click()
    await expect(reader.getByTestId('ai-note-row')).toHaveCount(3)
    await expect(reader.getByTestId('ai-note-row').filter({ hasText: 'site photos' })).toContainText('Marked wrong')

    // "Open the message" closes the panel and goes to that chat
    await reader.getByTestId('ai-note-row').filter({ hasText: 'Which drawing revision' }).getByRole('button', { name: 'Open the message' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`/chat/${aiChat}$`))

    // a superadmin who is not on the silent-test list sees numbers but no notes
    reviewer = false
    await page.getByLabel('Chat admin').click()
    await page.getByRole('dialog').getByRole('tab', { name: 'Hagerstone AI' }).click()
    const again = page.getByTestId('ai-reader')
    await expect(again).toContainText(`shown only to: ${ONE.name}`)
    await expect(again.getByTestId('ai-note-row')).toHaveCount(0)
  } finally {
    await server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: 'admin' }, 'resolution=merge-duplicates')
  }
})
