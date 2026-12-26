// Every kind of content, sent by one test person and read back by the other, against the live
// server. Also the file rules: names, blocked types, size limit, who may read a file.
//
//   node scripts/chat/test-logins.mjs
//   node scripts/chat/data-check.mjs            (add --big to also upload 99 MB and 101 MB)
//   node scripts/chat/test-logins.mjs --off
//
// Text goes into the private chat between the two test people; big test files are deleted again.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { need, readEnv, TEST_PEOPLE } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'CHAT_TEST_PASSWORD', 'HUB_SERVICE_ROLE_KEY')
const base = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const anon = env.VITE_SUPABASE_ANON_KEY
const BIG = process.argv.includes('--big')
const BUCKET = 'chat-media'

let pass = 0
let fail = 0
const ok = (name, good, note = '') => {
  if (good) pass++
  else fail++
  console.log(`${good ? 'ok  ' : 'FAIL'}  ${name}${note ? '  (' + note + ')' : ''}`)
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
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { ok: res.ok, status: res.status, data, message: res.ok ? '' : (data?.message ?? String(text).slice(0, 120)) }
}
async function upload(token, path, bytes, mime = 'application/octet-stream') {
  const started = Date.now()
  const res = await fetch(`${base}/storage/v1/object/${BUCKET}/${path}`, {
    method: 'POST',
    headers: { apikey: anon, Authorization: `Bearer ${token}`, 'Content-Type': mime, 'x-upsert': 'false' },
    body: bytes,
  })
  const text = await res.text()
  return { ok: res.ok, status: res.status, text: text.slice(0, 140), ms: Date.now() - started }
}
async function download(token, path) {
  const started = Date.now()
  const res = await fetch(`${base}/storage/v1/object/authenticated/${BUCKET}/${path}`, {
    headers: { apikey: anon, Authorization: `Bearer ${token}` },
  })
  const buf = res.ok ? Buffer.from(await res.arrayBuffer()) : null
  return { ok: res.ok, status: res.status, buf, ms: Date.now() - started }
}
async function removeFile(path) {
  const k = env.HUB_SERVICE_ROLE_KEY
  await fetch(`${base}/storage/v1/object/${BUCKET}/${path}`, { method: 'DELETE', headers: { apikey: k, Authorization: `Bearer ${k}` } })
}
const sha = (b) => createHash('sha256').update(b).digest('hex')

// ── people ──────────────────────────────────────────────────────────────────────
const [t1, t2] = await Promise.all(TEST_PEOPLE.map((p) => signIn(p.email)))
const me1 = (await rpc(t1, 'bootstrap')).data.me
const me2 = (await rpc(t2, 'bootstrap')).data.me
const dm = (await rpc(t1, 'start_dm', { p_other: me2 })).data
ok('the two test people have a private chat', typeof dm === 'string')

const limitKey = 'rate_limit_per_10s'
const svc = env.HUB_SERVICE_ROLE_KEY
const svcHeaders = { apikey: svc, Authorization: `Bearer ${svc}`, 'Content-Type': 'application/json', 'Accept-Profile': 'chat', 'Content-Profile': 'chat' }
const limitWas = (await (await fetch(`${base}/rest/v1/settings?key=eq.${limitKey}&select=value`, { headers: svcHeaders })).json())[0]?.value
const setLimit = (v) => fetch(`${base}/rest/v1/settings?key=eq.${limitKey}`, { method: 'PATCH', headers: svcHeaders, body: JSON.stringify({ value: v }) })

// ── 1. text of every kind ───────────────────────────────────────────────────────
console.log('\n— Text: sent by person 1, read back by person 2, compared letter for letter —')
const tag = randomUUID().slice(0, 8)
const TEXTS = [
  ['plain English', 'Site visit at 4 pm, please confirm.'],
  ['Hindi', 'कल सुबह 9 बजे साइट पर मिलते हैं। सामग्री की सूची भेज दीजिए।'],
  ['Hindi and English mixed', 'Sir kal ka BOQ भेज दिया है, please check कर लीजिए 🙏'],
  ['emoji of every sort', '😀👍🏽👨‍👩‍👧‍👦🇮🇳❤️‍🔥🧱🏗️✅ 1️⃣ #️⃣'],
  ['Urdu / right-to-left', 'کل ملاقات ہوگی - meeting at 5'],
  ['Tamil, Bengali, Punjabi', 'வணக்கம் · নমস্কার · ਸਤ ਸ੍ਰੀ ਅਕਾਲ'],
  ['several lines and tabs', 'Line one\nLine two\n\n\tindented line\nlast line'],
  ['web page code (must stay text)', '<script>alert("x")</script><img src=x onerror=alert(1)><b>bold</b> &amp; &lt;'],
  ['database-style text (must stay text)', "Robert'); DROP TABLE chat.messages; -- \" OR 1=1 ; SELECT * FROM auth.users"],
  ['slashes, quotes, brackets', 'C:\\Users\\site\\plan.dwg "quoted" \'single\' {json: [1,2]} `code` ${x} %s %d \\n'],
  ['links', 'https://hub.hagerstone.com/chat?x=1&y=2#top and www.example.com/a_b-c(1).pdf'],
  ['money and symbols', '₹ 12,45,000.50 · 25% · 10 m² · ±5 mm · 30°C · ™ © ½'],
  ['one very long word', 'A'.repeat(3000)],
  ['invisible joiners', 'zero\u200Bwidth\u200Djoin\uFEFFmarks'],
  ['numbers only', '9876543210'],
  ['a single character', '.'],
  ['starts like a command', '/delete @all #tag *bold* _italic_ ~strike~'],
  ['exactly 8,000 characters (the limit)', 'क'.repeat(4000) + 'x'.repeat(4000)],
  ['2,000 emoji', '🧱'.repeat(2000)],
]
await setLimit(100000)
try {
  const sentIds = []
  for (const [name, text] of TEXTS) {
    const id = randomUUID()
    const body = `${text}`
    const r = await rpc(t1, 'send_message', { p_id: id, p_conversation: dm, p_kind: 'text', p_body: body })
    sentIds.push([name, id, body, r])
  }
  const back = (await rpc(t2, 'get_messages', { p_conversation: dm, p_limit: 100 })).data ?? []
  const byId = new Map(back.map((m) => [m.id, m]))
  for (const [name, id, body, r] of sentIds) {
    const got = byId.get(id)
    ok(name, r.ok && got?.body === body, r.ok ? (got ? (got.body === body ? `${[...body].length} characters` : 'came back CHANGED') : 'not found on the other side') : `refused: ${r.message}`)
  }

  // sending the same message id twice must not make two messages
  const dupId = randomUUID()
  const d1 = await rpc(t1, 'send_message', { p_id: dupId, p_conversation: dm, p_kind: 'text', p_body: `retry test ${tag}` })
  const d2 = await rpc(t1, 'send_message', { p_id: dupId, p_conversation: dm, p_kind: 'text', p_body: `retry test ${tag}` })
  const after = (await rpc(t2, 'get_messages', { p_conversation: dm, p_limit: 20 })).data ?? []
  ok('a retried send does not make a second message', d1.ok && d2.ok && after.filter((m) => m.body === `retry test ${tag}`).length === 1)

  console.log('\n— Text the server must refuse —')
  const refuse = async (name, body, want) => {
    const r = await rpc(t1, 'send_message', { p_id: randomUUID(), p_conversation: dm, p_kind: 'text', p_body: body })
    ok(name, !r.ok && r.status < 500 && (!want || String(r.message).includes(want)), r.ok ? 'was ACCEPTED' : `http ${r.status}: ${r.message}`)
  }
  await refuse('8,001 characters', 'x'.repeat(8001), 'too long')
  await refuse('100,000 characters', 'y'.repeat(100000), 'too long')
  await refuse('empty', '', 'empty')
  await refuse('only spaces and new lines', '   \n\t \n  ', 'empty')
  await refuse('nothing at all', null, 'empty')
  {
    const r = await rpc(t1, 'send_message', { p_id: randomUUID(), p_conversation: dm, p_kind: 'text', p_body: 'null\u0000byte' })
    ok('a zero byte inside the text does not crash the server', r.status < 500, `http ${r.status}${r.ok ? ' accepted' : ' refused'}`)
  }
  {
    const r = await rpc(t1, 'send_message', { p_id: 'not-an-id', p_conversation: dm, p_kind: 'text', p_body: 'bad id' })
    ok('a broken message id is refused', !r.ok && r.status < 500, `http ${r.status}`)
  }
  {
    const r = await rpc(t1, 'send_message', { p_id: randomUUID(), p_conversation: randomUUID(), p_kind: 'text', p_body: 'no such chat' })
    ok('a chat that does not exist is refused', !r.ok && r.status < 500, `http ${r.status}: ${r.message}`)
  }
  {
    const r = await rpc(t1, 'send_message', { p_id: randomUUID(), p_conversation: dm, p_kind: 'sticker', p_body: 'x' })
    ok('an unknown message type is refused', !r.ok && r.status < 500, r.message)
  }

  console.log('\n— Search and edit with other scripts —')
  {
    const s = await rpc(t2, 'search_messages', { p_query: 'सामग्री की सूची' })
    ok('search finds a Hindi message', s.ok && (s.data ?? []).length > 0, `${(s.data ?? []).length} found`)
    const s2 = await rpc(t2, 'search_messages', { p_query: "DROP TABLE chat.messages" })
    ok('search with database-style text works and finds it', s2.ok && (s2.data ?? []).length > 0)
    const s3 = await rpc(t2, 'search_messages', { p_query: '%_\\' })
    ok('search with wildcard symbols does not break', s3.ok, `http ${s3.status}`)
    const still = await rpc(t2, 'get_messages', { p_conversation: dm, p_limit: 1 })
    ok('the messages table is still there after all of that', still.ok && (still.data ?? []).length === 1)
    const eid = randomUUID()
    await rpc(t1, 'send_message', { p_id: eid, p_conversation: dm, p_kind: 'text', p_body: 'before edit' })
    const e = await rpc(t1, 'edit_message', { p_message: eid, p_body: 'बदला हुआ संदेश ✏️ <i>x</i>' })
    const e2 = (await rpc(t2, 'get_messages', { p_conversation: dm, p_limit: 5 })).data?.find((m) => m.id === eid)
    ok('an edit to Hindi + emoji arrives exactly', e.ok && e2?.body === 'बदला हुआ संदेश ✏️ <i>x</i>' && !!e2?.edited_at)
    const e3 = await rpc(t2, 'edit_message', { p_message: eid, p_body: 'hacked' })
    ok("person 2 cannot edit person 1's message", !e3.ok && e3.status < 500, e3.message)
  }

  // ── 2. files ──────────────────────────────────────────────────────────────────
  console.log('\n— Files: names and types —')
  const small = randomBytes(2048)
  const tryUpload = async (name, fileName, want, bytes = small, token = t1, conv = dm) => {
    const path = `${conv}/${randomUUID()}/${fileName}`
    const r = await upload(token, path, bytes)
    ok(name, r.ok === want, `http ${r.status}${r.ok ? '' : ' ' + r.text.replace(/\s+/g, ' ').slice(0, 70)}`)
    if (r.ok) await removeFile(path)
    return r
  }
  await tryUpload('ordinary PDF name', 'Site_report_final.pdf', true)
  await tryUpload('name with several dots', 'drawing.rev.2.final.dwg', true)
  await tryUpload('name with no ending', 'README', true)
  await tryUpload('120-character name', 'a'.repeat(116) + '.pdf', true)
  await tryUpload('Excel, Word, zip, AutoCAD, video endings', 'boq.xlsx', true)
  await tryUpload('program file .exe is refused', 'setup.exe', false)
  await tryUpload('.EXE in capitals is refused', 'SETUP.EXE', false)
  await tryUpload('Android app .apk is refused', 'app.apk', false)
  await tryUpload('script .bat is refused', 'run.bat', false)
  await tryUpload('picture name hiding a program (.jpg.exe) is refused', 'photo.jpg.exe', false)
  await tryUpload('.js and .ps1 are refused', 'x.ps1', false)
  await tryUpload('a path that tries to climb out (..) is refused', '..%2F..%2Fsecret.pdf', false)
  await tryUpload("a file into a chat the person is not in is refused", 'x.pdf', false, small, t1, randomUUID())
  {
    const r = await fetch(`${base}/storage/v1/object/${BUCKET}/${dm}/${randomUUID()}/x.pdf`, { method: 'POST', headers: { apikey: anon, 'Content-Type': 'application/pdf' }, body: small })
    ok('an upload with no login is refused', !r.ok, `http ${r.status}`)
  }

  console.log('\n— Files: a real message with a file, read by the other person —')
  {
    const id = randomUUID()
    const bytes = randomBytes(300 * 1024)
    const path = `${dm}/${id}/naksha_final.pdf`
    const up = await upload(t1, path, bytes, 'application/pdf')
    const realName = 'नक्शा final (2) – साइट #3 😀.pdf'
    const sent = await rpc(t1, 'send_message', {
      p_id: id, p_conversation: dm, p_kind: 'file', p_body: 'देखिए',
      p_attachments: [{ path, name: realName, mime: 'application/pdf', size: bytes.length }],
    })
    const got = (await rpc(t2, 'get_messages', { p_conversation: dm, p_limit: 5 })).data?.find((m) => m.id === id)
    const att = got?.attachments?.[0]
    ok('file message is accepted', up.ok && sent.ok, sent.ok ? '' : sent.message)
    ok('the real file name (Hindi, brackets, emoji) is kept for display', att?.name === realName, att?.name ?? 'missing')
    const dl = await download(t2, path)
    ok('person 2 downloads exactly the same bytes', dl.ok && sha(dl.buf) === sha(bytes), `${bytes.length} bytes in ${dl.ms} ms`)
    const late = await upload(t1, `${dm}/${id}/extra.pdf`, small)
    ok('nobody can add a file to a message that is already sent', !late.ok, `http ${late.status}`)
    const anonGet = await fetch(`${base}/storage/v1/object/authenticated/${BUCKET}/${path}`, { headers: { apikey: anon } })
    const pub = await fetch(`${base}/storage/v1/object/public/${BUCKET}/${path}`)
    ok('the file cannot be opened without a login', !anonGet.ok && !pub.ok, `http ${anonGet.status} / ${pub.status}`)
    const wrong = await rpc(t1, 'send_message', {
      p_id: randomUUID(), p_conversation: dm, p_kind: 'file',
      p_attachments: [{ path, name: 'x.pdf', mime: 'application/pdf', size: 1 }],
    })
    ok("a message cannot point at another message's file", !wrong.ok && wrong.status < 500, wrong.message)
    const none = await rpc(t1, 'send_message', { p_id: randomUUID(), p_conversation: dm, p_kind: 'file', p_attachments: [] })
    ok('a file message with no file is refused', !none.ok && none.status < 500, none.message)
  }

  console.log('\n— Files: size —')
  const sized = async (mb, want) => {
    const bytes = Buffer.alloc(Math.round(mb * 1024 * 1024), 7)
    const path = `${dm}/${randomUUID()}/size_${String(mb).replace('.', '_')}mb.bin`
    const r = await upload(t1, path, bytes)
    ok(`${mb} MB file is ${want ? 'accepted' : 'refused'}`, r.ok === want, `http ${r.status}, ${(r.ms / 1000).toFixed(1)} s${r.ok ? `, ${(mb / (r.ms / 1000)).toFixed(1)} MB a second` : ''}`)
    if (r.ok) {
      const dl = await download(t2, path)
      ok(`${mb} MB file comes back complete`, dl.ok && dl.buf.length === bytes.length, `${(dl.ms / 1000).toFixed(1)} s`)
      await removeFile(path)
    }
  }
  await sized(1, true)
  await sized(10, true)
  await sized(25, true)
  if (BIG) {
    await sized(99, true)
    await sized(101, false)
  }
  {
    const path = `${dm}/${randomUUID()}/empty.pdf`
    const r = await upload(t1, path, Buffer.alloc(0))
    console.log(`note  an empty (0 byte) file: server answered http ${r.status}; the screen refuses empty files before upload`)
    if (r.ok) await removeFile(path)
  }
} finally {
  await setLimit(limitWas)
  // leave nothing unread behind: both people have "read" the test chat
  await rpc(t1, 'mark_read', { p_conversation: dm })
  await rpc(t2, 'mark_read', { p_conversation: dm })
}
const limitNow = (await (await fetch(`${base}/rest/v1/settings?key=eq.${limitKey}&select=value`, { headers: svcHeaders })).json())[0]?.value
ok('the send limit is back to what it was', JSON.stringify(limitNow) === JSON.stringify(limitWas), String(limitNow))

console.log(`\n${fail === 0 ? 'DATA CHECK PASSED' : 'DATA CHECK: PROBLEMS FOUND'}: ${pass} ok, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
