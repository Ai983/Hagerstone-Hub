// Creates (once) the two chat test logins, "Chat Test 1" and "Chat Test 2", on the live server,
// and switches them on or off. They are kept OFF between test sessions so they do not
// show up in the Hub's people pickers.
//
//   node scripts/chat/test-logins.mjs          create if missing, switch on
//   node scripts/chat/test-logins.mjs --off    switch off (is_active = false, login blocked)
//   node scripts/chat/test-logins.mjs --new-password   give both a new password (saved in .env)
//
// Since 26 Dec 2026 the Hub blocks the login of every person who is switched off
// (public.set_employee_active), so "on" also lifts that block and "off" sets it.
//
// Needs VITE_SUPABASE_URL and HUB_SERVICE_ROLE_KEY in .env. Nothing secret is printed.
import { randomBytes } from 'node:crypto'
import { addToEnv, need, readEnv, setInEnv, TEST_PEOPLE } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'HUB_SERVICE_ROLE_KEY')
const URL_BASE = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const KEY = env.HUB_SERVICE_ROLE_KEY
const off = process.argv.includes('--off')

const renew = process.argv.includes('--new-password')
let password = env.CHAT_TEST_PASSWORD
if (!password || renew) {
  password = randomBytes(18).toString('base64url') + 'aA1!'
  if (env.CHAT_TEST_PASSWORD) setInEnv('CHAT_TEST_PASSWORD', password)
  else addToEnv('CHAT_TEST_PASSWORD', password)
  console.log('Generated a password for the test logins and saved it in .env as CHAT_TEST_PASSWORD.')
}

async function call(path, init = {}) {
  const res = await fetch(URL_BASE + path, {
    ...init,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  })
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { ok: res.ok, status: res.status, body }
}

async function findAuthUser(email) {
  for (let page = 1; page <= 20; page++) {
    const r = await call(`/auth/v1/admin/users?page=${page}&per_page=200`)
    if (!r.ok) throw new Error(`could not list logins (${r.status})`)
    const users = r.body?.users ?? []
    const hit = users.find((u) => (u.email ?? '').toLowerCase() === email)
    if (hit) return hit
    if (users.length < 200) return null
  }
  return null
}

for (const person of TEST_PEOPLE) {
  const found = await call(`/rest/v1/employees?select=id,auth_user_id,is_active&email=eq.${encodeURIComponent(person.email)}`)
  if (!found.ok) throw new Error(`could not read employees (${found.status})`)
  let row = found.body[0]

  if (!row && off) {
    console.log(`${person.name}: does not exist, nothing to switch off`)
    continue
  }

  if (!row) {
    let user = await findAuthUser(person.email)
    if (!user) {
      const made = await call('/auth/v1/admin/users', {
        method: 'POST',
        body: JSON.stringify({ email: person.email, password, email_confirm: true, user_metadata: { full_name: person.name } }),
      })
      if (!made.ok) throw new Error(`could not create the login for ${person.name} (${made.status}): ${made.body?.msg ?? made.body?.message ?? ''}`)
      user = made.body
    }
    const ins = await call('/rest/v1/employees', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        auth_user_id: user.id,
        name: person.name,
        email: person.email,
        role: 'ai',
        designation: 'Test account (chat), not a person',
        staff_type: 'office',
        is_active: true,
        must_change_password: false,
        finance_active: false,
        cps_active: false,
      }),
    })
    if (!ins.ok) throw new Error(`could not add ${person.name} to employees (${ins.status}): ${ins.body?.message ?? ''}`)
    row = ins.body[0]
    console.log(`${person.name}: created`)
  }

  const want = !off
  if (row.is_active !== want) {
    const up = await call(`/rest/v1/employees?id=eq.${row.id}`, { method: 'PATCH', body: JSON.stringify({ is_active: want }) })
    if (!up.ok) throw new Error(`could not switch ${person.name} ${want ? 'on' : 'off'} (${up.status})`)
  }
  // The login itself: open when on, blocked when off; and the new password, if one was asked for.
  if (row.auth_user_id) {
    const login = await call(`/auth/v1/admin/users/${row.auth_user_id}`, {
      method: 'PUT',
      body: JSON.stringify({ ban_duration: want ? 'none' : '876000h', ...(renew ? { password } : {}) }),
    })
    if (!login.ok) throw new Error(`could not ${want ? 'open' : 'block'} the login of ${person.name} (${login.status})`)
  }
  console.log(`${person.name}: ${want ? 'ON' : 'OFF'}${renew ? ', new password' : ''}  employee ${row.id}  login ${row.auth_user_id}`)
}
