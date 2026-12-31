import { readFileSync } from 'node:fs'
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test'
import { setNotice } from './notice'

// "My tasks" in chat, by hand in a real browser: the list, finishing a task with proof,
// approving, sending back, the task card on a message, and the superadmin's
// "Reminders and tasks" tab.
//
// The task screens are tested against PRETEND task data: every call that reads or changes
// a Hub task (my_tasks, task_cards, task_touch, the Hub's submit/verify functions, the
// proof upload) is answered here in the test, so no test task ever lands in the company's
// real task list. The real server rules are covered by supabase/sql/chat_92_followup_tests.sql.
// The admin tab and the sample reminder do talk to the real server (chat data only).

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const API = env.VITE_SUPABASE_URL
const ONE = { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1', id: '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f' }
const TWO = { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2', id: 'c96741ca-35c4-467e-86a9-bf20890db296' }
const stamp = new Date().toISOString().slice(5, 19).replace('T', ' ')
const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10)
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

test.describe.configure({ mode: 'serial' })

let ctx: BrowserContext
let page: Page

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

// ── the pretend tasks ─────────────────────────────────────────────────────────
interface Fake {
  id: string; title: string; status: string; team: string; due_date: string; due_time: string | null
  to: string; by: string; on_behalf_of: string | null; late_days: number; created_at: string
  submitted_at: string | null; verified_at: string | null; message_id: string | null; conversation_id: string | null
  description: string | null; reason: string | null
  proof: { text: string | null; files: { url: string; type: string; name: string; size: number }[]; at: string } | null
}
const base = { team: 'ai', due_time: null, on_behalf_of: null, late_days: 0, created_at: new Date().toISOString(), submitted_at: null, verified_at: null, message_id: null, conversation_id: null, description: null, reason: null, proof: null }
const T_DO = 'aaaaaaaa-0000-4000-8000-000000000001'
const T_LATE = 'aaaaaaaa-0000-4000-8000-000000000002'
const T_CHECK = 'aaaaaaaa-0000-4000-8000-000000000003'
const T_BACK = 'aaaaaaaa-0000-4000-8000-000000000004'
let tasks: Fake[] = []
const calls: { fn: string; body: Record<string, unknown> }[] = []

function resetTasks() {
  tasks = [
    { ...base, id: T_DO, title: `Send the revised BOQ ${stamp}`, status: 'assigned', due_date: today, due_time: '16:30', to: ONE.id, by: TWO.id, description: 'From chat: E2E test group' },
    { ...base, id: T_LATE, title: `Update the site register ${stamp}`, status: 'in_progress', due_date: '2026-12-01', late_days: 3, to: ONE.id, by: TWO.id, reason: 'Two pages are missing' },
    { ...base, id: T_CHECK, title: `Get three quotes ${stamp}`, status: 'under_review', due_date: today, to: TWO.id, by: ONE.id, submitted_at: new Date().toISOString(),
      proof: { text: 'All three attached', files: [{ url: 'https://example.com/quotes.pdf', type: 'application/pdf', name: 'quotes.pdf', size: 20480 }], at: new Date().toISOString() } },
    { ...base, id: T_BACK, title: `Call the lift vendor ${stamp}`, status: 'submitted', due_date: today, to: TWO.id, by: ONE.id, submitted_at: new Date().toISOString(),
      proof: { text: 'Called, no answer', files: [], at: new Date().toISOString() } },
  ]
  calls.length = 0
}
const json = (route: Route, body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
const sent = (route: Route) => (route.request().postDataJSON() ?? {}) as Record<string, unknown>

async function pretend(context: BrowserContext) {
  await context.route('**/rest/v1/rpc/my_tasks', (route) =>
    json(route, { enabled: true, can_give: true, approve_all: true, head_of: null, tasks }))
  await context.route('**/rest/v1/rpc/task_cards', (route) => {
    const ids = (sent(route).p_ids ?? []) as string[]
    return json(route, tasks.filter((x) => ids.includes(x.id)))
  })
  await context.route('**/rest/v1/rpc/task_touch', (route) => {
    const hit = tasks.find((x) => x.id === sent(route).p_task)
    return hit ? json(route, hit) : route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ code: 'P0002', message: 'chat: task not found' }) })
  })
  await context.route('**/storage/v1/object/delegation-uploads/**', (route) => {
    calls.push({ fn: 'upload', body: { url: route.request().url() } })
    return json(route, { Key: 'delegation-uploads/test', Id: 'test' })
  })
  await context.route('**/functions/v1/del-submit-task', (route) => {
    const body = sent(route)
    calls.push({ fn: 'submit', body })
    const hit = tasks.find((x) => x.id === body.task_id)!
    hit.status = 'submitted'
    hit.submitted_at = new Date().toISOString()
    hit.late_days = 0
    hit.proof = { text: String(body.text), files: (body.attachments ?? []) as { url: string; type: string; name: string; size: number }[], at: new Date().toISOString() }
    return json(route, { submission_id: 'sub-1', message: 'ok' })
  })
  await context.route('**/functions/v1/del-verify-task', (route) => {
    const body = sent(route)
    calls.push({ fn: 'verify', body })
    const hit = tasks.find((x) => x.id === body.task_id)!
    if (body.decision === 'reject') {
      hit.status = 'in_progress'
      hit.reason = String(body.reject_reason)
    } else {
      hit.status = 'completed'
    }
    hit.verified_at = new Date().toISOString()
    return json(route, { success: true })
  })
}

const panel = () => page.getByTestId('tasks-panel')
const taskRow = (title: string) => panel().getByTestId('task-row').filter({ hasText: title })

test.beforeAll(async ({ browser }) => {
  expect(env.CHAT_TEST_PASSWORD, 'run scripts/chat/test-logins.mjs first').toBeTruthy()
  await setNotice(env, true)
  resetTasks()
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

test('the old delegation board is gone from the dashboard', async () => {
  await page.goto('/dashboard')
  await expect(page.getByText(/Namaste/)).toBeVisible()
  await expect(page.getByText('Chal Rahe')).toHaveCount(0)
  await expect(page.getByText(/Team\s*[—-]\s*Delegation/)).toHaveCount(0)
})

test('the tasks button shows how many tasks wait for me, and opens My tasks', async () => {
  await page.goto('/chat')
  await expect(page.getByLabel('New chat')).toBeVisible()
  // 2 to do + 2 finished ones I must check
  await expect(page.getByTestId('tasks-badge')).toHaveText('4')
  await page.getByLabel('My tasks').click()
  await expect(page).toHaveURL(/\?tasks=open$/)
  await expect(panel().getByRole('tab', { name: /To do/ })).toHaveAttribute('aria-selected', 'true')
  // the late one comes first
  await expect(panel().getByTestId('task-row').first()).toContainText('Update the site register')
  await expect(taskRow('Update the site register')).toContainText('3 days late')
  await expect(taskRow('Send the revised BOQ')).toContainText('Due today')
  await expect(taskRow('Send the revised BOQ')).toContainText(`From ${TWO.name}`)
  await page.screenshot({ path: 'test-results/screens/tasks-list.png' })
})

test('a task that was sent back shows the reason', async () => {
  await taskRow('Update the site register').click()
  await expect(page).toHaveURL(new RegExp(`\\?tasks=${T_LATE}$`))
  const detail = page.getByTestId('task-detail')
  await expect(detail).toContainText('Sent back')
  await expect(detail).toContainText('Two pages are missing')
  await panel().getByLabel('Back').click()
  await expect(page).toHaveURL(/\?tasks=open$/)
})

test('finishing a task needs proof: a note or a file, then it waits for approval', async () => {
  await taskRow('Send the revised BOQ').click()
  const detail = page.getByTestId('task-detail')
  await expect(detail).toContainText('4:30 pm')
  await detail.getByRole('button', { name: 'Done, attach proof' }).click()
  const send = detail.getByRole('button', { name: 'Send proof' })
  await expect(send).toBeDisabled() // nothing written, nothing attached

  // a file the Hub's storage would refuse is refused here, with a reason
  await detail.getByTestId('proof-files').setInputFiles({ name: 'movie.mp4', mimeType: 'video/mp4', buffer: Buffer.from('x') })
  await expect(page.getByText(/movie\.mp4 cannot be attached/)).toBeVisible()
  await expect(send).toBeDisabled()

  await detail.getByTestId('proof-files').setInputFiles({ name: 'sent.png', mimeType: 'image/png', buffer: PIXEL })
  await expect(detail).toContainText('sent.png')
  await expect(send).toBeEnabled()
  await detail.getByLabel('What did you do? Write a short note').fill('Sent by email at 3 pm')
  await page.screenshot({ path: 'test-results/screens/tasks-proof.png' })
  await send.click()

  await expect(page.getByText('Proof sent. It now waits for approval.')).toBeVisible()
  await expect(detail).toContainText('Waiting for approval')
  await expect(detail.getByTestId('task-proof')).toContainText('Sent by email at 3 pm')
  await expect(detail.getByRole('button', { name: 'Done, attach proof' })).toHaveCount(0)
  expect(calls.filter((c) => c.fn === 'upload')).toHaveLength(1)
  const submit = calls.find((c) => c.fn === 'submit')!
  expect(submit.body.task_id).toBe(T_DO)
  expect(submit.body.text).toBe('Sent by email at 3 pm')
  expect((submit.body.attachments as { name: string }[])[0].name).toBe('sent.png')

  await panel().getByLabel('Back').click()
  await expect(panel().getByRole('heading', { name: /Waiting for approval/ })).toBeVisible()
  await expect(page.getByTestId('tasks-badge')).toHaveText('3')
})

test('the giver sees the proof and approves', async () => {
  await panel().getByRole('tab', { name: /Given by me/ }).click()
  await expect(panel().getByRole('heading', { name: /Check the proof/ })).toBeVisible()
  await taskRow('Get three quotes').click()
  const detail = page.getByTestId('task-detail')
  await expect(detail.getByTestId('task-proof')).toContainText('All three attached')
  await expect(detail.getByRole('link', { name: /quotes\.pdf/ })).toHaveAttribute('href', 'https://example.com/quotes.pdf')
  await page.screenshot({ path: 'test-results/screens/tasks-check.png' })
  await detail.getByRole('button', { name: 'Approve' }).click()
  await expect(page.getByText('Task approved')).toBeVisible()
  await expect(detail).toContainText('Done')
  await expect(detail.getByRole('button', { name: 'Approve' })).toHaveCount(0)
  expect(calls.find((c) => c.fn === 'verify')!.body).toMatchObject({ task_id: T_CHECK, decision: 'approve' })
  await panel().getByLabel('Back').click()
})

test('sending a task back needs a reason', async () => {
  await taskRow('Call the lift vendor').click()
  const detail = page.getByTestId('task-detail')
  await detail.getByRole('button', { name: 'Send back' }).click()
  const confirm = detail.getByRole('button', { name: 'Send back' })
  await expect(confirm).toBeDisabled()
  await detail.getByLabel('Why are you sending it back?').fill('Please call again tomorrow morning')
  await confirm.click()
  await expect(page.getByText('Task sent back')).toBeVisible()
  expect(calls.filter((c) => c.fn === 'verify').at(-1)!.body).toMatchObject({ task_id: T_BACK, decision: 'reject', reject_reason: 'Please call again tomorrow morning' })
  await panel().getByLabel('Back').click()
  await expect(panel().getByRole('heading', { name: /Not finished yet/ })).toBeVisible()
  await expect(page.getByTestId('tasks-badge')).toHaveText('1')

  // closing goes back to the chat list, with no extra step left in the history
  await panel().getByRole('button', { name: 'Close' }).click()
  await expect(panel()).toHaveCount(0)
  await expect(page).toHaveURL(/\/chat$/)
})

test('a message that became a task carries a live task card, which opens the task', async () => {
  resetTasks()
  const text = `card ${stamp}`
  // open the private chat with the other test person and send a message
  await page.getByLabel('New chat').click()
  await page.getByLabel('Search people').fill(TWO.name)
  await page.getByRole('dialog').getByRole('button').filter({ hasText: TWO.name }).click()
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}$/)
  await page.getByLabel('Type a message').fill(text)
  await page.getByLabel('Type a message').press('Enter')
  const bubble = page.getByTestId('chat-message').filter({ hasText: text })
  await expect(bubble).toBeVisible()

  // pretend that message was made into the "Get three quotes" task
  await ctx.route('**/rest/v1/rpc/get_messages', async (route) => {
    const res = await route.fetch()
    const rows = (await res.json()) as { body: string | null; meta: Record<string, unknown> }[]
    for (const m of rows) {
      if (m.body === text) m.meta = { ...m.meta, task: { id: T_CHECK, title: 'Get three quotes', to: TWO.id, by: ONE.id, at: new Date().toISOString() } }
    }
    await route.fulfill({ response: res, json: rows })
  })
  await page.reload()
  const chip = page.getByTestId('chat-message').filter({ hasText: text }).getByTestId('task-chip')
  await expect(chip).toContainText('Task for Chat')
  await expect(chip.getByTestId('task-status')).toHaveText('Check the proof')
  await expect(chip).toBeInViewport()
  await page.waitForTimeout(400)
  await page.screenshot({ path: 'test-results/screens/tasks-card.png' })
  await chip.click()
  await expect(page.getByTestId('task-detail')).toContainText('Get three quotes')
  await expect(page).toHaveURL(new RegExp(`/chat/[0-9a-f-]{36}\\?tasks=${T_CHECK}$`))
  // on a phone the same screen fills the display
  await page.setViewportSize({ width: 390, height: 800 })
  await page.reload()
  await expect(page.getByTestId('task-detail')).toContainText('Get three quotes')
  const box = await page.getByTestId('tasks-panel').boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(390)
  await page.screenshot({ path: 'test-results/screens/tasks-phone.png' })
  await page.getByTestId('tasks-panel').getByLabel('Back').click()
  await expect(page.getByTestId('tasks-panel').getByRole('tab', { name: /To do/ })).toBeVisible()
  await page.screenshot({ path: 'test-results/screens/tasks-phone-list.png' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goBack()
  await expect(page.getByTestId('tasks-panel')).toHaveCount(0)
  await ctx.unroute('**/rest/v1/rpc/get_messages')
})

test('superadmin: the "Reminders and tasks" tab shows both switches (off), and a sample reminder arrives', async () => {
  await server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: 'superadmin' }, 'resolution=merge-duplicates')
  try {
    await page.goto('/chat')
    await page.getByLabel('Chat admin').click()
    const admin = page.getByRole('dialog')
    await admin.getByRole('tab', { name: 'Reminders and tasks' }).click()
    const tab = admin.getByTestId('followups-tab')
    await expect(tab.getByRole('checkbox', { name: /Attendance reminders/ })).not.toBeChecked()
    await expect(tab.getByRole('checkbox', { name: /Task follow-ups/ })).not.toBeChecked()
    await expect(tab.getByLabel('Punch-in reminders at')).toHaveValue('10:00, 11:00')
    await expect(tab.getByLabel('Check-out reminder at')).toHaveValue('19:30')
    await expect(tab).toContainText('Must punch in today')
    await page.screenshot({ path: 'test-results/screens/tasks-admin.png', fullPage: false })

    // a wrong time is refused before anything is saved
    await tab.getByLabel('Punch-in reminders at').fill('10:00, 25:99')
    await tab.getByRole('button', { name: 'Save' }).first().click()
    await expect(page.getByText('Write each time like 10:00 or 19:30')).toBeVisible()
    await tab.getByLabel('Punch-in reminders at').fill('10:00, 11:00')

    await tab.getByRole('button', { name: 'Send me a sample' }).click()
    await expect(page.getByText('Sent. Look in your Hagerstone Bot chat.')).toBeVisible()
    await admin.getByRole('button', { name: 'Close' }).click()
    const botRow = page.getByRole('button').filter({ hasText: 'Hagerstone Bot' }).first()
    await expect(botRow).toContainText('You have not marked attendance today')
    await botRow.click()
    const note = page.getByTestId('chat-message').filter({ hasText: '(Test) You have not marked attendance today' }).last()
    await expect(note).toContainText('Attendance')
    await expect(note.getByRole('link', { name: /Mark attendance/ })).toHaveAttribute('href', /^https:\/\/.+attend/)
    await page.screenshot({ path: 'test-results/screens/tasks-reminder.png' })
  } finally {
    await server('POST', 'user_roles?on_conflict=employee_id', { employee_id: ONE.id, role: 'admin' }, 'resolution=merge-duplicates')
  }
})
