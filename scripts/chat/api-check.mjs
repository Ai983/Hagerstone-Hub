// Quick health check of the live API after a change on the server: every schema the apps
// use must still answer, and `chat` must be reachable. Prints status codes only.
//   node scripts/chat/api-check.mjs
import { need, readEnv } from './env.mjs'

const env = readEnv()
need(env, 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY')
const base = env.VITE_SUPABASE_URL.replace(/\/$/, '')
const key = env.VITE_SUPABASE_ANON_KEY

const probes = [
  ['public', '/rest/v1/roles?select=id&limit=1'],
  ['public', '/rest/v1/employees?select=id&limit=1'],
  ['cps', '/rest/v1/cps_users?select=id&limit=1'],
  ['finance', '/rest/v1/employees?select=id&limit=1'],
  ['hr', '/rest/v1/sites?select=id&limit=1'],
  ['marketing', '/rest/v1/?'],
  ['lcs', '/rest/v1/?'],
  ['facade', '/rest/v1/?'],
]

let bad = 0
for (const [schema, path] of probes) {
  const res = await fetch(base + path, { headers: { apikey: key, Authorization: `Bearer ${key}`, 'Accept-Profile': schema } })
  const body = await res.text()
  // 200 = answered; 401/403 = answered "not allowed for a visitor" (still means the schema is served).
  const served = !body.includes('PGRST106') && res.status < 500
  if (!served) bad++
  console.log(`${served ? 'ok  ' : 'BAD '} ${schema.padEnd(10)} http ${res.status}${served ? '' : '  ' + body.slice(0, 120)}`)
}

const chat = await fetch(base + '/rest/v1/rpc/bootstrap', {
  method: 'POST',
  headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Profile': 'chat', 'Content-Type': 'application/json' },
  body: '{}',
})
const chatBody = await chat.text()
const exposed = !chatBody.includes('PGRST106')
const refused = chat.status === 401 || chat.status === 403
console.log(`${exposed ? 'ok  ' : 'BAD '} chat       schema is served`)
console.log(`${refused ? 'ok  ' : 'BAD '} chat       a visitor who is not signed in is refused (http ${chat.status})`)
if (!exposed || !refused) bad++

const auth = await fetch(base + '/auth/v1/health', { headers: { apikey: key } })
console.log(`${auth.ok ? 'ok  ' : 'BAD '} login service http ${auth.status}`)
if (!auth.ok) bad++

console.log(bad ? `\n${bad} PROBLEM(S)` : '\nAPI HEALTHY')
process.exit(bad ? 1 : 0)
