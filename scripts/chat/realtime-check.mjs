// End-to-end check of instant delivery, using the two chat test logins against the live server.
//
//   node scripts/chat/realtime-check.mjs
//
// 1. Both test people sign in and open their private inbox channel.
// 2. Person 2 must be REFUSED when trying to listen on person 1's inbox.
// 3. A message from 2 to 1 must reach 1's inbox; 1 reads it; 2 must get the blue-tick event.
//
// If the `chat` schema is not yet reachable over the API, step 3 waits for a message sent
// on the server instead (see --wait), so the socket path can be proven on its own.
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { need, readEnv, TEST_PEOPLE } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'CHAT_TEST_PASSWORD')
const waitArg = process.argv.indexOf('--wait')
const WAIT_S = waitArg > 0 ? Number(process.argv[waitArg + 1] ?? 60) : 60

const results = []
const ok = (name, pass, note = '') => {
  results.push(pass)
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${note ? '  (' + note + ')' : ''}`)
}

async function signIn(person) {
  const client = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data, error } = await client.auth.signInWithPassword({ email: person.email, password: env.CHAT_TEST_PASSWORD })
  if (error) throw new Error(`${person.name} could not sign in: ${error.message}`)
  await client.realtime.setAuth()
  return { client, uid: data.user.id, name: person.name, events: [] }
}

/** Opens a private channel; resolves with the final status ('SUBSCRIBED', 'CHANNEL_ERROR', 'TIMED_OUT'). */
function listen(who, topic, onEvent) {
  return new Promise((resolve) => {
    const ch = who.client.channel(topic, { config: { private: true } })
    ch.on('broadcast', { event: '*' }, (msg) => onEvent?.(msg.event, msg.payload))
    const timer = setTimeout(() => resolve({ status: 'TIMED_OUT', ch }), 10_000)
    ch.subscribe((status) => {
      if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timer)
        resolve({ status, ch })
      }
    })
  })
}

function waitFor(who, event, ms, match = () => true) {
  return new Promise((resolve) => {
    const started = Date.now()
    const tick = setInterval(() => {
      const hit = who.events.find((e) => e.event === event && match(e.payload))
      if (hit || Date.now() - started > ms) {
        clearInterval(tick)
        resolve(hit ?? null)
      }
    }, 20)
  })
}

const [p1, p2] = await Promise.all(TEST_PEOPLE.map(signIn))
ok('both test people can sign in', true)

for (const p of [p1, p2]) {
  const { status } = await listen(p, `chat:user:${p.uid}`, (event, payload) => p.events.push({ event, payload, at: Date.now() }))
  ok(`${p.name} can open their own inbox channel`, status === 'SUBSCRIBED', status)
}

const spy = await listen(p2, `chat:user:${p1.uid}`)
ok("person 2 is refused on person 1's inbox channel", spy.status !== 'SUBSCRIBED', spy.status)

const anon = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, { auth: { persistSession: false } })
const anonSpy = await listen({ client: anon }, `chat:user:${p1.uid}`)
ok("someone not signed in is refused on person 1's inbox channel", anonSpy.status !== 'SUBSCRIBED', anonSpy.status)

const chat1 = p1.client.schema('chat')
const chat2 = p2.client.schema('chat')
const boot = await chat1.rpc('bootstrap')

if (boot.error) {
  console.log(`NOTE  chat is not reachable over the API yet (${boot.error.code ?? ''} ${boot.error.message}).`)
  console.log(`WAITING ${WAIT_S}s for a message sent on the server to ${p1.name}...`)
  const got = await waitFor(p1, 'message', WAIT_S * 1000)
  ok('a message sent on the server reaches the inbox channel', !!got, got ? `"${got.payload?.message?.body ?? ''}"` : 'nothing arrived')
} else {
  const me1 = boot.data.me
  const conv = await chat2.rpc('start_dm', { p_other: me1 })
  ok('person 2 can open a private chat with person 1', !conv.error, conv.error?.message)

  const id = randomUUID()
  const body = `realtime check ${new Date().toISOString()}`
  const sentAt = Date.now()
  const sent = await chat2.rpc('send_message', { p_id: id, p_conversation: conv.data, p_body: body })
  ok('person 2 can send', !sent.error, sent.error?.message)
  const got = await waitFor(p1, 'message', 5000, (p) => p?.message?.id === id)
  ok('the message reaches person 1 instantly', !!got, got ? `${got.at - sentAt} ms after the send started` : 'nothing arrived in 5 s')

  const again = await chat2.rpc('send_message', { p_id: id, p_conversation: conv.data, p_body: body })
  ok('sending the same message twice does not duplicate it', !again.error && again.data?.seq === sent.data?.seq)

  const readAt = Date.now()
  const read = await chat1.rpc('mark_read', { p_conversation: conv.data })
  ok('person 1 can mark it read', !read.error, read.error?.message)
  const tick = await waitFor(p2, 'receipt', 5000, (p) => p?.conversation_id === conv.data)
  ok('person 2 gets the blue-tick event', !!tick, tick ? `${tick.at - readAt} ms` : 'nothing arrived in 5 s')

  let typed = null
  const typing = await listen(p1, `chat:conv:${conv.data}`, (event, payload) => { if (event === 'typing') typed = payload })
  ok('a member can join the typing channel of their chat', typing.status === 'SUBSCRIBED', typing.status)
  const typing2 = await listen(p2, `chat:conv:${conv.data}`)
  const sendResult = await typing2.ch.send({ type: 'broadcast', event: 'typing', payload: { by: 'p2' } })
  for (let i = 0; i < 150 && !typed; i++) await new Promise((r) => setTimeout(r, 20))
  ok('"typing" from one person reaches the other', !!typed, `send: ${sendResult}`)

  const outsider = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, { auth: { persistSession: false } })
  const outsiderJoin = await listen({ client: outsider }, `chat:conv:${conv.data}`)
  ok('someone not signed in cannot join the typing channel', outsiderJoin.status !== 'SUBSCRIBED', outsiderJoin.status)
  await outsider.removeAllChannels()
}

await Promise.all([p1.client.removeAllChannels(), p2.client.removeAllChannels(), anon.removeAllChannels()])
const failed = results.filter((r) => !r).length
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL REALTIME CHECKS PASSED')
process.exit(failed ? 1 : 0)
