// Load and speed test of chat against the live server, using only the two test logins.
//
//   node scripts/chat/test-logins.mjs
//   node scripts/chat/load-test.mjs                 100 devices; 20 s at 1/s, 30 s at 5/s, 300 s at 20/s
//   node scripts/chat/load-test.mjs --devices 100 --heavy 60 --rate 20
//   node scripts/chat/test-logins.mjs --off
//
// What it does:
//   * opens N live connections (half as "Chat Test 1", half as "Chat Test 2"), each listening
//     on that person's private inbox, exactly as an open Hub page does
//   * sends messages into one test group ("Load test (machines only)") at a fixed pace
//   * measures, for every message: how long the server took to accept it, and how long until
//     EVERY connected device had it; counts anything lost or delivered twice
//   * afterwards checks in the database that no message is missing and the numbering has no gap
//
// The per-person send limit (30 per 10 s) is raised for the duration and put back at the end.
// Messages stay in the test group; no real person is a member. Nothing secret is printed.
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { need, readEnv, TEST_PEOPLE } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'CHAT_TEST_PASSWORD', 'HUB_SERVICE_ROLE_KEY')
const base = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const anon = env.VITE_SUPABASE_ANON_KEY
const arg = (name, d) => {
  const i = process.argv.indexOf('--' + name)
  return i > 0 ? Number(process.argv[i + 1]) : d
}
const DEVICES = arg('devices', 100)
const HEAVY_S = arg('heavy', 300)
const HEAVY_RATE = arg('rate', 20)
const PHASES = [
  { name: 'normal day (1 message a second)', rate: 1, seconds: arg('normal', 20) },
  { name: 'busy (5 messages a second)', rate: 5, seconds: arg('busy', 30) },
  { name: `heavy (${HEAVY_RATE} messages a second)`, rate: HEAVY_RATE, seconds: HEAVY_S },
]
const GROUP = 'Load test (machines only)'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function signIn(email) {
  const res = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: env.CHAT_TEST_PASSWORD }),
  })
  if (!res.ok) throw new Error(`sign-in failed for a test login (http ${res.status})`)
  const j = await res.json()
  return { token: j.access_token, uid: j.user.id }
}
async function rpc(token, fn, args = {}) {
  const res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: anon, Authorization: `Bearer ${token}`, 'Content-Profile': 'chat', 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${fn}: http ${res.status} ${text.slice(0, 160)}`)
  return text ? JSON.parse(text) : null
}
async function setting(key, value) {
  const k = env.HUB_SERVICE_ROLE_KEY
  const headers = { apikey: k, Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', 'Accept-Profile': 'chat', 'Content-Profile': 'chat' }
  if (value === undefined) {
    const res = await fetch(`${base}/rest/v1/settings?key=eq.${key}&select=value`, { headers })
    return (await res.json())[0]?.value
  }
  const res = await fetch(`${base}/rest/v1/settings?key=eq.${key}`, { method: 'PATCH', headers, body: JSON.stringify({ value }) })
  if (!res.ok) throw new Error(`write ${key}: ${res.status}`)
}
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : NaN)
const stats = (list) => {
  const s = [...list].sort((a, b) => a - b)
  return { n: s.length, p50: pct(s, 50), p95: pct(s, 95), p99: pct(s, 99), max: s[s.length - 1] ?? NaN }
}
const fmt = (s) => `middle ${Math.round(s.p50)} ms, 95% under ${Math.round(s.p95)} ms, 99% under ${Math.round(s.p99)} ms, slowest ${Math.round(s.max)} ms`

// ── people and the test group ───────────────────────────────────────────────────
const people = await Promise.all(TEST_PEOPLE.map((p) => signIn(p.email)))
const boots = await Promise.all(people.map((p) => rpc(p.token, 'bootstrap')))
const list = await rpc(people[0].token, 'list_conversations')
let group = list.find((c) => c.title === GROUP)?.id
if (!group) {
  group = await rpc(people[0].token, 'create_group', { p_title: GROUP, p_member_ids: [boots[1].me], p_description: 'Used by the automated load test. No real person is a member.', p_only_admins_post: false })
}
const seqBefore = (await rpc(people[0].token, 'get_conversation', { p_conversation: group })).last_seq ?? 0

// ── N live connections ──────────────────────────────────────────────────────────
/** message id -> { at: time sending started, got: Map(device -> times received) } */
const sent = new Map()
let unexpected = 0
const devices = []
const t0 = Date.now()
process.stdout.write(`Opening ${DEVICES} live connections ... `)
for (let i = 0; i < DEVICES; i++) {
  const who = people[i % 2]
  const client = createClient(base, anon, { auth: { persistSession: false, autoRefreshToken: false } })
  await client.realtime.setAuth(who.token)
  const ch = client.channel(`chat:user:${who.uid}`, { config: { private: true } })
  ch.on('broadcast', { event: 'message' }, (msg) => {
    const id = msg.payload?.message?.id
    const rec = id && sent.get(id)
    if (!rec) { unexpected++; return }
    const times = rec.got.get(i)
    if (times) times.push(Date.now())
    else rec.got.set(i, [Date.now()])
  })
  devices.push(new Promise((resolve) => {
    const timer = setTimeout(() => resolve('TIMED_OUT'), 20_000)
    ch.subscribe((status) => {
      if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { clearTimeout(timer); resolve(status) }
    })
  }))
  if (i % 10 === 9) await sleep(250) // 40 a second: well under the server's joins-per-second limit
}
const joined = await Promise.all(devices)
const connected = joined.filter((s) => s === 'SUBSCRIBED').length
console.log(`${connected} of ${DEVICES} connected in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
if (connected < DEVICES) console.log(`  not connected: ${JSON.stringify(joined.reduce((m, s) => ({ ...m, [s]: (m[s] ?? 0) + 1 }), {}))}`)

// ── sending ─────────────────────────────────────────────────────────────────────
const limitWas = await setting('rate_limit_per_10s')
const results = []
let failed = 0
const failures = new Map()
try {
  await setting('rate_limit_per_10s', 100000)
  await sleep(1000)
  for (const phase of PHASES) {
    if (!(phase.seconds > 0)) continue
    const total = Math.round(phase.rate * phase.seconds)
    const gap = 1000 / phase.rate
    const acks = []
    const ids = []
    const pending = []
    const start = Date.now()
    process.stdout.write(`\n${phase.name}: sending ${total} messages over ${phase.seconds} s ... `)
    for (let n = 0; n < total; n++) {
      const due = start + n * gap
      const wait = due - Date.now()
      if (wait > 0) await sleep(wait)
      const id = randomUUID()
      const who = people[n % 2]
      const at = Date.now()
      sent.set(id, { at, got: new Map(), phase: phase.name })
      ids.push(id)
      pending.push(
        rpc(who.token, 'send_message', { p_id: id, p_conversation: group, p_kind: 'text', p_body: `load ${phase.rate}/s #${n + 1}` })
          .then(() => acks.push(Date.now() - at))
          .catch((e) => {
            failed++
            sent.get(id).failed = true
            const k = String(e.message).slice(0, 90)
            failures.set(k, (failures.get(k) ?? 0) + 1)
          }),
      )
    }
    await Promise.all(pending)
    const took = (Date.now() - start) / 1000
    console.log(`done in ${took.toFixed(1)} s (${(total / took).toFixed(1)} a second)`)
    results.push({ phase, ids, acks })
    await sleep(4000) // let the last deliveries arrive before the next phase
  }
} finally {
  await setting('rate_limit_per_10s', limitWas)
}
await sleep(3000)

// ── results ─────────────────────────────────────────────────────────────────────
let bad = failed > 0
console.log('\n════════ RESULT ════════')
for (const { phase, ids, acks } of results) {
  const ok = ids.filter((id) => !sent.get(id).failed)
  const delivery = []
  let missing = 0
  let twice = 0
  let complete = 0
  const lastDevice = []
  for (const id of ok) {
    const rec = sent.get(id)
    let worst = 0
    for (let d = 0; d < DEVICES; d++) {
      if (joined[d] !== 'SUBSCRIBED') continue
      const times = rec.got.get(d)
      if (!times) { missing++; continue }
      if (times.length > 1) twice++
      delivery.push(times[0] - rec.at)
      worst = Math.max(worst, times[0] - rec.at)
    }
    if (rec.got.size >= connected) { complete++; lastDevice.push(worst) }
  }
  console.log(`\n${phase.name}`)
  console.log(`  accepted by the server : ${ok.length} of ${ids.length}`)
  console.log(`  time to accept         : ${fmt(stats(acks))}`)
  console.log(`  time to reach a device : ${fmt(stats(delivery))}   (${delivery.length.toLocaleString('en-IN')} deliveries)`)
  console.log(`  time to reach ALL ${connected} devices: ${fmt(stats(lastDevice))}`)
  console.log(`  reached every device   : ${complete} of ${ok.length} messages`)
  console.log(`  lost deliveries        : ${missing}`)
  console.log(`  delivered twice        : ${twice}`)
  if (missing > 0) {
    // when did the live pushes stop arriving? one mark per 5 seconds: share of messages that reached every device
    const t0p = sent.get(ids[0]).at
    const buckets = new Map()
    for (const id of ok) {
      const rec = sent.get(id)
      const k = Math.floor((rec.at - t0p) / 5000)
      const b = buckets.get(k) ?? { all: 0, n: 0 }
      b.n++
      if (rec.got.size >= connected) b.all++
      buckets.set(k, b)
    }
    console.log('  every 5 s, % of messages pushed live to all devices: ' + [...buckets.entries()].sort((x, y) => x[0] - y[0]).map(([, b]) => Math.round((b.all * 100) / b.n)).join(' '))
  }
  const s = stats(delivery)
  if (missing > 0 || twice > 0 || !(s.p95 < 500)) bad = true
}
if (failures.size) {
  console.log('\nRefused or failed sends:')
  for (const [k, n] of failures) console.log(`  ${n} × ${k}`)
}
if (unexpected) console.log(`\n(${unexpected} other chat events arrived on the connections and were ignored)`)

// the database: every message stored once, numbering without a gap
const totalOk = [...sent.values()].filter((r) => !r.failed).length
const seqAfter = (await rpc(people[0].token, 'get_conversation', { p_conversation: group })).last_seq
const stored = seqAfter - seqBefore
console.log(`\nDatabase: ${stored} new messages stored for ${totalOk} accepted sends; numbering ${seqBefore + 1}..${seqAfter} ${stored === totalOk ? 'has no gap' : 'DOES NOT MATCH'}`)
if (stored !== totalOk) bad = true
const tail = await rpc(people[1].token, 'get_messages', { p_conversation: group, p_limit: 200 })
const seqs = tail.map((m) => m.seq).sort((a, b) => a - b)
const gapFree = seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1)
console.log(`Last ${tail.length} messages read back by the other person: ${gapFree ? 'in order, none missing' : 'GAP FOUND'}`)
if (!gapFree) bad = true

console.log(bad ? '\nLOAD TEST: PROBLEMS FOUND (see above)' : '\nLOAD TEST PASSED: nothing lost, nothing doubled, 95% of deliveries under half a second')
process.exit(bad ? 1 : 0)
