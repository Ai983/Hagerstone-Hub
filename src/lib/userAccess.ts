// What each person can really open, worked out from public.user_access_list().

export interface UserAccessRow {
  id: string
  code: string | null
  name: string
  email: string
  designation: string | null
  role: string
  active: boolean
  has_login: boolean
  login_blocked: boolean
  last_login: string | null
  last_punch: string | null
  modules: string[]
  finance_role: string | null
  finance_live: boolean
  cps_role: string | null
  cps_live: boolean
  marketing_role: string | null
  marketing_live: boolean
  hr_level: string
}

/**
 * yes    — can open and use it
 * tile   — the Hub shows the tile, but there is no live account in that system
 * hidden — a live account exists in that system, but the Hub tile is off
 * open   — removed from the Hub, but the account in that system still works
 * no     — no access
 */
export type AccessState = 'yes' | 'tile' | 'hidden' | 'open' | 'no'
export interface Access { state: AccessState; detail?: string }

export const SYSTEMS = [
  { id: 'attendance',       label: 'Attendance' },
  { id: 'finance_employee', label: 'Finance Employee' },
  { id: 'finance_admin',    label: 'Finance Admin' },
  { id: 'cps',              label: 'Procurement (CPS)' },
  { id: 'hireflow',         label: 'HireFlow (HR)' },
  { id: 'lcs',              label: 'LCS' },
  { id: 'marketing',        label: 'Marketing' },
  { id: 'facade',           label: 'Facade' },
  { id: 'scraper',          label: 'Scraper' },
] as const
export type SystemId = (typeof SYSTEMS)[number]['id']

const ROLE_NAMES: Record<string, string> = {
  approver_s1: 'S1 approver', approver_s2: 'S2 approver', it_head: 'IT head',
  hr_admin: 'HR admin', super_admin: 'Super admin',
}

export function roleName(role: string): string {
  if (ROLE_NAMES[role]) return ROLE_NAMES[role]
  const s = role.replace(/_/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function pair(tile: boolean, live: boolean, detail?: string): Access {
  if (tile && live) return { state: 'yes', detail }
  if (tile) return { state: 'tile' }
  if (live) return { state: 'hidden', detail }
  return { state: 'no' }
}

export function accessFor(u: UserAccessRow, system: SystemId): Access {
  if (!u.has_login || u.login_blocked) return { state: 'no' }
  if (!u.active) {
    // The Hub, Attendance and HireFlow refuse a removed person. Finance, CPS and Marketing
    // have their own account and do not ask the Hub, so those can be left open by mistake.
    const open = (system === 'finance_employee' && u.finance_live && u.finance_role === 'employee')
      || (system === 'finance_admin' && u.finance_live && u.finance_role !== 'employee')
      || (system === 'cps' && u.cps_live)
      || (system === 'marketing' && u.marketing_live)
    return { state: open ? 'open' : 'no' }
  }
  const tile = u.modules.includes(system)
  const role = (r: string | null) => (r ? roleName(r) : undefined)

  switch (system) {
    case 'finance_employee':
      // Everyone with a live Finance account can raise imprest, so an approver without this
      // tile is normal (work login / personal login) and is not reported as "hidden".
      return pair(tile, u.finance_live && (tile || u.finance_role === 'employee'))
    case 'finance_admin':
      return pair(tile, u.finance_live && !!u.finance_role && u.finance_role !== 'employee', role(u.finance_role))
    case 'cps':
      return pair(tile, u.cps_live, role(u.cps_role))
    case 'marketing':
      // Marketing asks for a short profile on the first visit, so no profile is not a fault.
      if (tile && !u.marketing_role) return { state: 'tile', detail: 'Not set up yet' }
      return pair(tile, u.marketing_live, role(u.marketing_role))
    case 'hireflow':
      return tile ? { state: 'yes', detail: u.hr_level === 'employee' ? undefined : roleName(u.hr_level) } : { state: 'no' }
    default:
      return { state: tile ? 'yes' : 'no' }
  }
}

/** Plain-words problems worth fixing. Empty = nothing to do. */
export function problemsFor(u: UserAccessRow): string[] {
  const out: string[] = []
  const states = SYSTEMS.map((s) => ({ label: s.label, ...accessFor(u, s.id) }))
  if (!u.active) {
    const open = states.filter((s) => s.state === 'open').map((s) => s.label)
    return open.length ? [`Removed from the Hub, but still open: ${open.join(', ')}`] : []
  }
  if (!u.has_login) out.push('No login')
  if (u.login_blocked) out.push('Login is blocked')
  for (const s of states) {
    if (s.state === 'tile' && !s.detail) out.push(`${s.label}: tile shows, but no working account`)
    if (s.state === 'hidden') out.push(`${s.label}: account is on, but the tile is off`)
  }
  return out
}
