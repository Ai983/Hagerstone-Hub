import { describe, expect, it } from 'vitest'
import { accessFor, problemsFor, type UserAccessRow } from './userAccess'

const base: UserAccessRow = {
  id: '1', code: 'HAG-1', name: 'A', email: 'a@x.com', designation: null, role: 'site_engineer',
  active: true, has_login: true, login_blocked: false, last_login: null, last_punch: null,
  modules: [], finance_role: null, finance_live: false, cps_role: null, cps_live: false,
  marketing_role: null, marketing_live: false, hr_level: 'employee',
}
const user = (o: Partial<UserAccessRow>) => ({ ...base, ...o })

describe('accessFor', () => {
  it('needs both the tile and a live account', () => {
    expect(accessFor(user({ modules: ['cps'], cps_live: true, cps_role: 'requestor' }), 'cps')).toEqual({ state: 'yes', detail: 'Requestor' })
    expect(accessFor(user({ modules: ['cps'] }), 'cps').state).toBe('tile')
    expect(accessFor(user({ cps_live: true, cps_role: 'requestor' }), 'cps').state).toBe('hidden')
    expect(accessFor(user({}), 'cps').state).toBe('no')
  })
  it('does not call an ordinary Finance account a Finance admin', () => {
    const u = user({ modules: ['finance_employee', 'finance_admin'], finance_live: true, finance_role: 'employee' })
    expect(accessFor(u, 'finance_employee').state).toBe('yes')
    expect(accessFor(u, 'finance_admin').state).toBe('tile')
  })
  it('an approver without the employee tile is not a problem', () => {
    const u = user({ modules: ['finance_admin'], finance_live: true, finance_role: 'approver_s2' })
    expect(accessFor(u, 'finance_admin')).toEqual({ state: 'yes', detail: 'S2 approver' })
    expect(problemsFor(u)).toEqual([])
  })
  it('Marketing with no profile yet is "not set up", not a fault', () => {
    const u = user({ modules: ['marketing'] })
    expect(accessFor(u, 'marketing')).toEqual({ state: 'tile', detail: 'Not set up yet' })
    expect(problemsFor(u)).toEqual([])
  })
  it('shows the HR level', () => {
    expect(accessFor(user({ modules: ['hireflow'], hr_level: 'hr_admin' }), 'hireflow').detail).toBe('HR admin')
  })
})

describe('problemsFor', () => {
  it('flags a removed person whose other accounts are open, until the login is blocked', () => {
    const u = user({ active: false, finance_live: true, finance_role: 'employee' })
    expect(problemsFor(u)[0]).toContain('Finance Employee')
    // Attendance checks the Hub itself, so a left-over tile is not "still open".
    expect(accessFor({ ...u, modules: ['attendance', 'cps'] }, 'attendance').state).toBe('no')
    expect(problemsFor(user({ active: false, modules: ['attendance', 'cps'] }))).toEqual([])
    expect(problemsFor({ ...u, login_blocked: true })).toEqual([])
  })
})
