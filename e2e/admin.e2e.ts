import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { setNotice, TEST_EMPLOYEES } from './notice'

// A superadmin reads a private chat: one tap on Open, no reason asked, and it is logged.
// Chat Test 1 is made superadmin for the length of this test, then set back to chat admin.
//   npx playwright test e2e/admin.e2e.ts

const env: Record<string, string> = {}
for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
}
const ONE = '48630bdc-ccdb-4063-8dfe-a0cf54d6a89f'

async function server(path: string, method: string, body?: unknown) {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${env.VITE_SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Profile': 'chat', 'Accept-Profile': 'chat' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]}: ${res.status}`)
}
const setRole = (role: string) => server(`user_roles?employee_id=eq.${ONE}`, 'PATCH', { role })
const forgetTestOpenings = () => server(`audit_grants?superadmin_id=in.(${TEST_EMPLOYEES.join(',')})`, 'DELETE')

test.beforeAll(async () => {
  await setNotice(env, true)
  await forgetTestOpenings()
  await setRole('superadmin')
})
test.afterAll(async () => {
  await setRole('admin')
  await forgetTestOpenings()
})

test('superadmin opens a private chat with one tap, and it is logged', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await context.addInitScript(() => sessionStorage.setItem('hs.loc.hide', '1'))
  const page = await context.newPage()
  await page.goto('/login')
  await page.locator('#email').fill('chat.test1@hagerstone.com')
  await page.locator('#password').fill(env.CHAT_TEST_PASSWORD ?? '')
  await page.locator('button[type=submit]').click()
  await page.waitForURL('**/dashboard', { timeout: 30_000 })
  await page.goto('/chat')

  await page.getByLabel('Chat admin').click()
  await page.getByRole('tab', { name: 'Private chats' }).click()
  const panel = page.getByRole('dialog')
  await expect(panel.getByText('Tap Open to read a private chat.')).toBeVisible()
  // only the chat between the two test people, never a real one
  const chat = panel.locator('div.border-b').filter({ hasText: 'Chat Test 1' }).filter({ hasText: 'Chat Test 2' }).last()
  await page.screenshot({ path: 'test-results/admin-1-private-chats.png' })
  await chat.getByRole('button', { name: 'Open', exact: true }).click()

  await expect(panel).toHaveCount(0)
  await expect(page).toHaveURL(/\/chat\/[0-9a-f-]{36}/)
  await expect(page.getByTestId('chat-message').last()).toBeVisible()

  await page.getByLabel('Chat admin').click()
  await page.getByRole('tab', { name: 'Audit log' }).click()
  const entry = panel.locator('div.border-b').filter({ hasText: 'Chat Test 1 opened' }).last()
  await expect(entry).toBeVisible()
  await expect(entry).not.toContainText('Reason')
  await page.screenshot({ path: 'test-results/admin-2-log.png' })
  await context.close()
})
