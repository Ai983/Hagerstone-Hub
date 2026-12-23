import { readFileSync } from 'node:fs'

// Runs once after all browser tests. The test logins leave location points
// behind (a blocked browser records "GPS off", the location test records real
// points); remove them so HR's location screens never show the test people.
const TEST_EMPLOYEES = ['48630bdc-ccdb-4063-8dfe-a0cf54d6a89f', 'c96741ca-35c4-467e-86a9-bf20890db296']

export default async function cleanup() {
  const env: Record<string, string> = {}
  for (const line of readFileSync('.env', 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  const key = env.HUB_SERVICE_ROLE_KEY
  if (!key || !env.VITE_SUPABASE_URL) return
  const res = await fetch(`${env.VITE_SUPABASE_URL}/rest/v1/location_tracking?employee_id=in.(${TEST_EMPLOYEES.join(',')})`, {
    method: 'DELETE',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Profile': 'hr', Prefer: 'return=representation' },
  })
  const gone = res.ok ? ((await res.json()) as unknown[]).length : -1
  console.log(gone >= 0 ? `clean-up: removed ${gone} test location point(s)` : `clean-up: could not remove test location points (${res.status})`)
}
