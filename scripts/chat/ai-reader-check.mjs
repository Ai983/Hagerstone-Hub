// Live check of the AI reading group chats: the two test logins talk in their own test
// group, the reader reads it once, and this script shows what it noted.
//
//   node scripts/chat/ai-reader-check.mjs
//
// What it does on the live server, and undoes at the end (also when it fails):
//   - narrows the reader to ONE group, "E2E test group" (only the two test logins are in it),
//     and switches reading on for the minute the test takes; no other group is read
//   - the test logins write five messages there
//   - afterwards: reading off, the settings as they were, the test notes removed
// It costs real money, well under a cent on the small model. The test logins must be on
// (node scripts/chat/test-logins.mjs) and on the pilot list. Nothing secret is printed.
import { randomUUID } from 'node:crypto'
import { need, readEnv, TEST_PEOPLE } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'HUB_SERVICE_ROLE_KEY', 'CHAT_TEST_PASSWORD')
const base = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const anon = env.VITE_SUPABASE_ANON_KEY
const service = env.HUB_SERVICE_ROLE_KEY
const GROUP = 'E2E test group'

let bad = 0
const say = (ok, what) => {
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'BAD '} ${what}`)
}

async function rest(key, token, path, init = {}) {
  const res = await fetch(base + path, {
    ...init,
    headers: {
      apikey: key, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
      'Accept-Profile': 'chat', 'Content-Profile': 'chat', ...(init.headers ?? {}),
    },
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path.split('?')[0]}: http ${res.status} ${text.slice(0, 300)}`)
  return text ? JSON.parse(text) : null
}
const rpc = (token, fn, args = {}) => rest(anon, token, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
const admin = (fn, args = {}) => rest(service, service, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
const table = (path, init) => rest(service, service, `/rest/v1/${path}`, init)
const setting = async (key) => (await table(`settings?key=eq.${key}&select=value`))[0]?.value
const setSetting = (key, value) => table(`settings?key=eq.${key}`, { method: 'PATCH', body: JSON.stringify({ value }) })

async function signIn(email) {
  const res = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: env.CHAT_TEST_PASSWORD }),
  })
  if (!res.ok) throw new Error(`sign-in failed for a test login (http ${res.status}); run scripts/chat/test-logins.mjs`)
  return (await res.json()).access_token
}

const before = { enabled: await setting('ai_reader_enabled'), cfg: await setting('ai_reader') }
if (before.enabled !== false) throw new Error('reading is switched on already; this test only runs while it is off')
let group = null
let logFrom = 0

try {
  const people = await table(`employees?select=id,name,email&email=in.(${TEST_PEOPLE.map((p) => p.email).join(',')})`, { headers: { 'Accept-Profile': 'public' } })
  const one = people.find((p) => p.email === TEST_PEOPLE[0].email)
  const two = people.find((p) => p.email === TEST_PEOPLE[1].email)
  if (!one || !two) throw new Error('the test logins do not exist; run scripts/chat/test-logins.mjs')

  for (const g of await table(`conversations?select=id&type=eq.group&title=eq.${encodeURIComponent(GROUP)}`)) {
    const in_ = (await table(`members?conversation_id=eq.${g.id}&select=*`)).filter((m) => !m.left_at).map((m) => m.employee_id)
    if (in_.length === 2 && in_.includes(one.id) && in_.includes(two.id)) group = g.id
  }
  if (!group) throw new Error(`no group "${GROUP}" with only the two test logins in it`)
  logFrom = (await table('ai_log?select=id&order=id.desc&limit=1'))[0]?.id ?? 0

  // only this one group, read as soon as it is written
  await setSetting('ai_reader', { ...before.cfg, only_groups: [group], quiet_minutes: 0 })
  await setSetting('ai_reader_enabled', true)
  const seeded = await admin('_ai_reader_tick')
  const list = await table('ai_reads?select=conversation_id')
  say(list.length === 1 && list[0].conversation_id === group, `reading is on for one group only (first tick: ${JSON.stringify(seeded)})`)

  const t1 = await signIn(one.email)
  const t2 = await signIn(two.email)
  const stamp = new Date().toISOString().slice(11, 19)
  const send = (token, body) => rpc(token, 'send_message', { p_id: randomUUID(), p_conversation: group, p_kind: 'text', p_body: body })
  const talk = [
    [t2, `${one.name}, please send the revised BOQ for Tower B to the client by tomorrow evening (${stamp})`],
    [t1, 'Ok, kal shaam tak bhej dunga'],
    [t1, `${two.name}, which drawing revision should I use for the false ceiling on the 3rd floor?`],
    [t2, 'Aaj office mein chai bahut acchi bani thi'],
    [t1, 'Main Friday tak site ka snag list bhi bana ke share kar dunga'],
  ]
  for (const [token, body] of talk) await send(token, body)
  console.log('\nWritten in the test group:')
  talk.forEach(([token, body]) => console.log(`   ${token === t1 ? one.name : two.name}: ${body}`))

  const res = await fetch(`${base}/functions/v1/chat-ai`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${service}`, apikey: service, 'Content-Type': 'application/json' },
    body: JSON.stringify({ job: 'reader', wait: true }),
  })
  const out = await res.json().catch(() => ({}))
  say(res.ok && out.ok === true && out.groups <= 1, `the reader ran (${JSON.stringify(out)})`)
  // the every-minute job on the server may have picked the group up first: wait until it is read
  for (let i = 0; i < 45; i++) {
    const r = (await table(`ai_reads?conversation_id=eq.${group}&select=read_at,claimed_at`))[0]
    if (r?.read_at && !r.claimed_at) break
    await new Promise((done) => setTimeout(done, 2000))
  }

  const name = (id) => (id === one.id ? one.name : id === two.id ? two.name : id ?? '-')
  const notes = await table(`ai_suggestions?conversation_id=eq.${group}&select=kind,status,summary,due,by_employee,for_employee,confidence&order=id`)
  console.log('\nWhat the AI noted:')
  for (const n of notes) {
    console.log(`   [${n.kind}] ${n.summary}  · said by ${name(n.by_employee)} · for ${name(n.for_employee)}${n.due ? ' · by ' + n.due : ''} · sure ${n.confidence}`)
  }
  const task = notes.find((n) => n.kind === 'task')
  say(!!task && task.by_employee === two.id && task.for_employee === one.id && /BOQ/i.test(task.summary), 'the request for the BOQ is noted as work asked of Chat Test 1 by Chat Test 2')
  say(!!task?.due, `it carries the day it is due (${task?.due ?? 'none'})`)
  say(notes.some((n) => n.kind === 'promise' && n.by_employee === one.id), 'a promise by Chat Test 1 is noted')
  say(notes.some((n) => n.kind === 'question' && n.status === 'waiting' && n.by_employee === one.id), 'the open question waits its day before it counts as unanswered')
  say(!notes.some((n) => /chai/i.test(n.summary)), 'small talk is not noted')

  const read = (await table(`ai_reads?conversation_id=eq.${group}&select=memory,last_seq,fails`))[0]
  console.log('\nIts few lines of memory for this group:')
  console.log((read?.memory ?? '(none)').split('\n').map((l) => '   │ ' + l).join('\n'))
  say(!!read?.memory && read.fails === 0, 'the group has a short memory and no failed read')

  const others = await table(`ai_reads?conversation_id=neq.${group}&select=conversation_id`)
  say(others.length === 0, 'no other group was put on the reading list')
} catch (e) {
  bad++
  console.log(`STOPPED: ${e.message}`)
} finally {
  await setSetting('ai_reader_enabled', false)
  await setSetting('ai_reader', before.cfg)
  if (group) {
    await table(`ai_suggestions?conversation_id=eq.${group}`, { method: 'DELETE' })
    await table(`ai_reads?conversation_id=eq.${group}`, { method: 'DELETE' })
  }
  const logs = await table(`ai_log?id=gt.${logFrom}&job=eq.reader&select=status,cost_usd,ms,error`)
  const cost = logs.reduce((s, l) => s + Number(l.cost_usd ?? 0), 0)
  console.log(`\n${logs.length} read(s), $${cost.toFixed(5)} in all${logs[0] ? `, ${logs[0].ms} ms` : ''}${logs.some((l) => l.error) ? ', error: ' + logs.find((l) => l.error).error : ''}`)
  console.log(`reading switch put back to: ${await setting('ai_reader_enabled')}; test notes removed`)
}
process.exit(bad ? 1 : 0)
