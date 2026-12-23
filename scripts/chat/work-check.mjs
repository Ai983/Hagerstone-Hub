// Live check of the two server-side work features that need the real internet:
//   1. link preview: a message with a web link gets its preview card from the server
//   2. bot door: an alert posted through chat-bot-post arrives in the person's bot chat
// Uses the two test logins (switch them on first: node scripts/chat/test-logins.mjs).
//
//   node scripts/chat/work-check.mjs            link preview
//   node scripts/chat/work-check.mjs --bot      also expect a bot alert (posted separately on the server)
//
// Nothing secret is printed.
import { randomUUID } from 'node:crypto'
import { need, readEnv, TEST_PEOPLE } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'CHAT_TEST_PASSWORD')
const base = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const anon = env.VITE_SUPABASE_ANON_KEY
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let bad = 0
const say = (ok, what) => {
  if (!ok) bad++
  console.log(`${ok ? 'ok  ' : 'BAD '} ${what}`)
}

async function signIn(email) {
  const res = await fetch(`${base}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: anon, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: env.CHAT_TEST_PASSWORD }),
  })
  if (!res.ok) throw new Error(`sign-in failed for a test login (http ${res.status})`)
  return (await res.json()).access_token
}

async function rpc(token, fn, args = {}) {
  const res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: anon, Authorization: `Bearer ${token}`, 'Content-Profile': 'chat', 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${fn}: http ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

const [t1, t2] = await Promise.all(TEST_PEOPLE.map((p) => signIn(p.email)))
const b2 = await rpc(t2, 'bootstrap')
const conv = await rpc(t1, 'start_dm', { p_other: b2.me })

// 1. link preview -----------------------------------------------------------------------------
const id = randomUUID()
const started = Date.now()
await rpc(t1, 'send_message', { p_id: id, p_conversation: conv, p_kind: 'text', p_body: 'Reference: https://www.wikipedia.org/ (test)' })
let link = null
for (let i = 0; i < 30 && !link; i++) {
  await sleep(500)
  const msgs = await rpc(t2, 'get_messages', { p_conversation: conv, p_limit: 5 })
  link = msgs.find((m) => m.id === id)?.meta?.link ?? null
}
say(!!link, `a message with a link gets a preview from the server${link ? ` in ${((Date.now() - started) / 1000).toFixed(1)} s: "${link.title}" (${link.site})` : ''}`)
if (link) {
  say(link.url === 'https://www.wikipedia.org/', 'the preview is for the address in the message')
  if (link.image) {
    const sign = (token) =>
      fetch(`${base}/storage/v1/object/sign/chat-media/${link.image}`, {
        method: 'POST',
        headers: { apikey: anon, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expiresIn: 60 }),
      })
    const res = await sign(t2)
    say(res.ok, `the preview picture is kept in our own storage and the receiver can open it (http ${res.status})`)
    if (res.ok) {
      const { signedURL } = await res.json()
      const img = await fetch(`${base}/storage/v1${signedURL}`)
      say(img.ok && (img.headers.get('content-type') ?? '').startsWith('image/'), `it is a real picture (${img.headers.get('content-type')}, ${(await img.arrayBuffer()).byteLength} bytes)`)
    }
  } else {
    console.log('note the page offered no usable picture')
  }
}

// an address on our own network must never get a preview
const id2 = randomUUID()
await rpc(t1, 'send_message', { p_id: id2, p_conversation: conv, p_kind: 'text', p_body: 'internal http://kong:8000/ and http://127.0.0.1:54322/ and http://169.254.169.254/latest/meta-data' })
await sleep(4000)
const after = await rpc(t2, 'get_messages', { p_conversation: conv, p_limit: 5 })
say(!after.find((m) => m.id === id2)?.meta?.link, 'a link to an internal address gets no preview')

await rpc(t1, 'delete_message', { p_message: id, p_for_everyone: true })
await rpc(t1, 'delete_message', { p_message: id2, p_for_everyone: true })

// 2. bot door ---------------------------------------------------------------------------------
if (process.argv.includes('--bot')) {
  const list = await rpc(t1, 'list_conversations')
  const bot = list.find((c) => c.origin === 'bot')
  say(!!bot, 'the person has a bot chat')
  if (bot) {
    const msgs = await rpc(t1, 'get_messages', { p_conversation: bot.id, p_limit: 5 })
    const last = msgs[msgs.length - 1]
    say(last?.bot === 'Finance' && last?.sender_id === null && /approved/.test(last?.body ?? ''), `the alert is there, from "${last?.bot}": "${last?.body}"`)
    say(last?.meta?.action?.url === 'https://hub.hagerstone.com/dashboard' && last?.meta?.action?.label === 'Open in Hub', 'with its button')
    say(bot.title === 'Hagerstone Bot' && bot.unread >= 1, `the chat is called "${bot.title}" and shows as unread (${bot.unread})`)
    let refused = false
    try {
      await rpc(t1, 'send_message', { p_id: randomUUID(), p_conversation: bot.id, p_kind: 'text', p_body: 'hello bot' })
    } catch {
      refused = true
    }
    say(refused, 'the person cannot write back in the bot chat')
    let hidden = false
    try {
      await rpc(t2, 'get_messages', { p_conversation: bot.id })
    } catch {
      hidden = true
    }
    say(hidden, 'another person cannot read those alerts')
  }
}

console.log(bad ? `\n${bad} PROBLEM(S)` : '\nWORK CHECKS PASSED')
process.exit(bad ? 1 : 0)
