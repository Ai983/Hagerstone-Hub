// The first-run notice ("Welcome to Hagerstone Chat") is stored per person on the
// server. Tests set it directly: chat.e2e.ts clears it to test the notice itself,
// the other files mark it as read so it is not in their way.
export const TEST_EMPLOYEES = ['48630bdc-ccdb-4063-8dfe-a0cf54d6a89f', 'c96741ca-35c4-467e-86a9-bf20890db296']

export async function setNotice(env: Record<string, string>, accepted: boolean): Promise<void> {
  const key = env.HUB_SERVICE_ROLE_KEY
  const res = await fetch(`${env.VITE_SUPABASE_URL}/rest/v1/profiles?on_conflict=employee_id`, {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'Content-Profile': 'chat',
      Prefer: 'resolution=merge-duplicates',
    },
    body: JSON.stringify(TEST_EMPLOYEES.map((employee_id) => ({ employee_id, notice_accepted_at: accepted ? new Date().toISOString() : null }))),
  })
  if (!res.ok) throw new Error(`could not set the notice state: ${res.status} ${await res.text()}`)
}
