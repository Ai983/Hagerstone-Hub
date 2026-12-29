import { useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient, useIsFetching } from '@tanstack/react-query'
import { AlertTriangle, ArrowLeft, Check, Edit, FileSpreadsheet, FileText, RefreshCw, Send, UserPlus, UserX } from 'lucide-react'
import { toast } from 'sonner'
import { supabase } from '../../lib/supabase'
import { edgeFunctionError } from '../../lib/edgeFunctionError'
import { useAuth } from '../../hooks/useAuth'
import { Badge } from '../../components/ui/badge'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { ROLE_LABELS } from '../../config/roles'
import { canViewUserAccess } from '../../config/userAccess'
import { DprSettingsPanel } from '../../components/dpr/DprSettingsPanel'
import { EsiSettingsPanel } from '../../components/esi/EsiSettingsPanel'
import { hasUnsaved, useDprDrafts } from '../../lib/dprDrafts'
import { useEsiPermissions } from '../../lib/esiPermissions'
import { useEsiAccess } from '../../lib/esi'
import { useDprAccess } from '../../lib/dpr'
import { SYSTEMS, accessFor, problemsFor, type Access, type SystemId, type UserAccessRow } from '../../lib/userAccess'
import type { Employee, RoleId } from '../../types'

// One page for everyone's record and everyone's access.
//   * Admins add, edit, invite and deactivate people.
//   * The logins in config/userAccess.ts also see what each person can open in every system.
// An admin who is not on that list gets the page without the access part, and the founder,
// who is on the list but is not an admin, gets it without the buttons that change things.

type View = 'active' | 'attention' | 'removed'

// Admins get three views of the same people. The tab is in the address
// (?tab=esi), so it survives a reload and Back returns to it.
const TABS = [
  { id: 'systems', label: 'Systems' },
  { id: 'esi', label: 'ESI' },
  { id: 'dpr', label: 'DPR' },
] as const
type Tab = (typeof TABS)[number]['id']

interface Person {
  id: string
  name: string
  email: string
  code: string | null
  designation: string | null
  role: string
  active: boolean
  /** The full record. Only admins load it, and the buttons need it. */
  employee?: Employee
  row?: UserAccessRow
  access?: Record<SystemId, Access>
  problems: string[]
}

const day = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: '2-digit', timeZone: 'Asia/Kolkata' }) : 'Never'

const roleLabel = (role: string) => ROLE_LABELS[role as RoleId] ?? role

function AccessMark({ access }: { access: Access }) {
  if (access.state === 'no') return <span className="text-stone-300" aria-label="No access">–</span>
  if (access.state === 'yes') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800">
        <Check size={12} aria-hidden="true" /> {access.detail ?? 'Yes'}
      </span>
    )
  }
  return (
    <span className="inline-flex rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900">
      {access.state === 'open' ? 'Still open' : access.state === 'tile' ? access.detail ?? 'Tile only' : 'Tile off'}
    </span>
  )
}

function Who({ p }: { p: Person }) {
  return (
    <>
      <div className="font-medium text-stone-800">{p.name}</div>
      <div className="text-xs text-stone-500">{[p.code, p.designation].filter(Boolean).join(' · ')}</div>
      <div className="text-xs text-stone-500 break-all">{p.email}</div>
      <div className="mt-1 flex flex-wrap gap-1">
        <Badge variant="secondary" className="text-xs font-normal">{roleLabel(p.role)}</Badge>
        {!p.active && <Badge variant="outline" className="text-xs font-normal bg-gray-50 text-gray-500 border-gray-200">Removed</Badge>}
      </div>
      {p.problems.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {p.problems.map((t) => (
            <li key={t} className="flex items-start gap-1 text-xs text-amber-800">
              <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" /> {t}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function Activity({ p }: { p: Person }) {
  const lines = [
    p.employee && ['Onboarded', p.employee.onboarded_at ? day(p.employee.onboarded_at) : 'Not yet'],
    p.row && ['Last login', day(p.row.last_login)],
    p.row && ['Last punch', day(p.row.last_punch)],
  ].filter(Boolean) as string[][]
  return (
    <dl className="text-xs text-stone-500">
      {lines.map(([k, v]) => (
        <div key={k} className="flex gap-1.5 whitespace-nowrap"><dt className="text-stone-400">{k}</dt><dd>{v}</dd></div>
      ))}
    </dl>
  )
}

export function EmployeesPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { employee: me, isAdmin } = useAuth()
  const seesAccess = canViewUserAccess(me)
  const [params, setParams] = useSearchParams()
  // DPR and ESI administration is narrower than Hub admin; the server says who.
  const dprAccess = useDprAccess(isAdmin).data
  const esiAccess = useEsiAccess().data
  const dprAdmin = isAdmin && !!dprAccess?.is_admin
  const esiAdmin = isAdmin && !!esiAccess?.is_admin
  const tabs = TABS.filter((t) => t.id === 'systems' || (t.id === 'esi' ? esiAdmin : dprAdmin))
  const tab: Tab = tabs.find((t) => t.id === params.get('tab'))?.id ?? 'systems'
  const esi = useEsiPermissions(tab === 'esi')
  const [dprDrafts] = useDprDrafts(me?.id ?? '')
  const dprFetching = useIsFetching({ queryKey: ['dpr-settings'] }) + useIsFetching({ queryKey: ['dpr-sites'] })
  const seesEsiReports = esiAdmin || !!esiAccess?.can_view
  const seesDprReports = dprAdmin || !!dprAccess?.is_incharge
  const [search, setSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const [system, setSystem] = useState<SystemId | 'all'>('all')
  const [view, setView] = useState<View>('active')

  const employees = useQuery({
    queryKey: ['employees'],
    enabled: isAdmin,
    queryFn: async () => {
      const { data, error } = await supabase.from('employees').select('*').order('created_at', { ascending: false })
      if (error) throw error
      return data as Employee[]
    },
  })

  const accessList = useQuery({
    queryKey: ['user-access-list'],
    enabled: seesAccess,
    queryFn: async () => {
      const { data, error } = await supabase.rpc('user_access_list')
      if (error) throw error
      return (data ?? []) as UserAccessRow[]
    },
  })

  const reload = () => {
    queryClient.invalidateQueries({ queryKey: ['employees'] })
    queryClient.invalidateQueries({ queryKey: ['user-access-list'] })
  }
  // The Refresh button re-reads what the open tab shows. Unsaved DPR edits stay.
  const refresh = () => {
    if (tab === 'systems') return reload()
    queryClient.invalidateQueries({ queryKey: ['employees'] })
    for (const key of tab === 'esi' ? ['esi-permissions'] : ['dpr-settings', 'dpr-sites']) {
      queryClient.invalidateQueries({ queryKey: [key] })
    }
  }

  const sendOnboardingMutation = useMutation({
    mutationFn: async (employee: Employee) => {
      const { data, error } = await supabase.functions.invoke('send-onboarding', {
        body: { employee_id: employee.id, channels: ['whatsapp'] },
      })
      // Non-2xx lands here with data null, so the server's reason is only in
      // the response body — without this the toast says nothing useful.
      if (error) throw await edgeFunctionError(error, 'Failed to send onboarding')
      if (data?.error) throw new Error(data.error)
      return data
    },
    onSuccess: (_, employee) => {
      const msg = employee.phone
        ? `Invite sent to ${employee.name} via WhatsApp`
        : `Account created for ${employee.name} — no phone on record, share credentials manually`
      toast.success(msg)
      reload()
    },
    onError: (err: Error) => toast.error(err.message || 'Failed to send onboarding'),
  })

  const deactivateMutation = useMutation({
    mutationFn: async (id: string) => {
      // Closes the Hub, Finance and CPS and blocks the login (supabase/sql/set_employee_active.sql).
      const { error } = await supabase.rpc('set_employee_active', { p_employee_id: id, p_active: false })
      if (error) throw error
    },
    onSuccess: () => {
      toast.success('Deactivated: login blocked and all access closed')
      reload()
    },
    onError: (err: Error) => toast.error(err.message || 'Failed to deactivate'),
  })

  const deactivate = (p: Person) => {
    const ask = `${p.active ? 'Deactivate' : 'Close all access for'} ${p.name}?\n\n`
      + `This blocks the login ${p.email} and closes the Hub, Finance, CPS and every other system. Records are kept.`
    if (confirm(ask)) deactivateMutation.mutate(p.id)
  }

  // Newest first, as Employee Management always was. The founder has no employee
  // records loaded, so that view keeps the database order (employee code).
  const people = useMemo<Person[]>(() => {
    const rows = new Map((accessList.data ?? []).map((r) => [r.id, r]))
    const withAccess = (row: UserAccessRow | undefined) => row && {
      row,
      access: Object.fromEntries(SYSTEMS.map((s) => [s.id, accessFor(row, s.id)])) as Record<SystemId, Access>,
      problems: problemsFor(row),
    }
    if (employees.data) {
      return employees.data.map((e) => ({
        id: e.id, name: e.name, email: e.email, code: e.employee_code, designation: e.designation,
        role: e.role, active: e.is_active, employee: e, problems: [], ...withAccess(rows.get(e.id)),
      }))
    }
    return isAdmin ? [] : [...rows.values()].map((r) => ({
      id: r.id, name: r.name, email: r.email, code: r.code, designation: r.designation,
      role: r.role, active: r.active, problems: [], ...withAccess(r),
    }))
  }, [employees.data, accessList.data, isAdmin])

  const isLoading = (isAdmin && employees.isLoading) || (seesAccess && accessList.isLoading)
  const isFetching = tab === 'systems' ? employees.isFetching || accessList.isFetching
    : tab === 'esi' ? employees.isFetching : dprFetching > 0
  const listError = (isAdmin ? employees.error : accessList.error) as { message?: string } | null
  // An admin can still manage people when only the access half fails to load.
  const showAccess = !!accessList.data
  const accessFailed = isAdmin && !!accessList.error

  const q = search.trim().toLowerCase()
  const matching = people.filter((p) =>
    (roleFilter === 'all' || p.role === roleFilter) &&
    (system === 'all' || !p.access || p.access[system].state !== 'no') &&
    (!q || [p.name, p.email, p.code, p.designation].some((t) => t?.toLowerCase().includes(q))))
  const inView = (v: View) =>
    matching.filter((p) => (v === 'attention' ? p.problems.length > 0 : v === 'active' ? p.active : !p.active))
  const shown = inView(view)

  const views: { id: View; label: string }[] = [
    { id: 'active', label: 'Active' },
    ...(showAccess ? [{ id: 'attention' as const, label: 'Needs attention' }] : []),
    { id: 'removed', label: 'Removed' },
  ]

  const actions = (p: Person) => {
    const emp = p.employee
    if (!isAdmin || !emp) return null
    return (
      <div className="flex flex-wrap lg:flex-col lg:items-start gap-x-1">
        <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => navigate(`/admin/employees/${emp.id}/edit`)}>
          <Edit size={12} className="mr-1.5" /> Edit
        </Button>
        {emp.is_active && (
          <Button
            variant="ghost" size="sm" className="h-7 px-2 text-xs text-blue-600 hover:text-blue-700"
            onClick={() => sendOnboardingMutation.mutate(emp)}
            disabled={sendOnboardingMutation.isPending}
          >
            <Send size={12} className="mr-1.5" /> {emp.onboarded_at ? 'Resend' : 'Send Invite'}
          </Button>
        )}
        {(emp.is_active || p.problems.length > 0) && emp.role !== 'admin' && emp.role !== 'founder' && (
          <Button
            variant="ghost" size="sm" className="h-7 px-2 text-xs text-red-600 hover:text-red-700"
            aria-label={`${emp.is_active ? 'Deactivate' : 'Close access for'} ${emp.name}`}
            onClick={() => deactivate(p)}
            disabled={deactivateMutation.isPending}
          >
            <UserX size={12} className="mr-1.5" /> {emp.is_active ? 'Deactivate' : 'Close access'}
          </Button>
        )}
      </div>
    )
  }

  const th = 'sticky top-0 z-10 bg-gray-50 border-b border-gray-100 px-3 py-3 text-left text-xs font-medium text-stone-500'
  const td = 'border-b border-gray-100 px-3 py-2.5'

  return (
    <div className="min-h-screen bg-amber-50">
      <header className="bg-white border-b border-gray-100 px-4 sm:px-6 py-4">
        <div className="max-w-[1500px] mx-auto flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <Button variant="ghost" size="sm" onClick={() => navigate('/dashboard')} aria-label="Dashboard">
              <ArrowLeft size={14} /> <span className="hidden sm:inline ml-1">Dashboard</span>
            </Button>
            <h1 className="font-semibold text-stone-800 truncate">Employee Management</h1>
          </div>
          <div className="ml-auto flex items-center gap-2 shrink-0">
            <Button variant="outline" size="sm" onClick={refresh} disabled={isFetching} aria-label="Refresh">
              <RefreshCw size={14} className={isFetching ? 'animate-spin' : ''} />
              <span className="hidden sm:inline ml-1.5">Refresh</span>
            </Button>
            {seesDprReports && (
              <Button variant="outline" size="sm" onClick={() => navigate('/dpr/reports')} aria-label="DPR Reports">
                <FileText size={14} />
                <span className="ml-1.5 sm:hidden">DPR</span>
                <span className="hidden sm:inline ml-1.5">DPR Reports</span>
              </Button>
            )}
            {seesEsiReports && (
              <Button variant="outline" size="sm" onClick={() => navigate('/esi/reports')} aria-label="ESI Reports">
                <FileSpreadsheet size={14} />
                <span className="ml-1.5 sm:hidden">ESI</span>
                <span className="hidden sm:inline ml-1.5">ESI Reports</span>
              </Button>
            )}
            {isAdmin && (
              <Button size="sm" onClick={() => navigate('/admin/employees/add')} className="bg-amber-800 hover:bg-amber-700" aria-label="Add Employee">
                <UserPlus size={14} /> <span className="hidden sm:inline ml-1.5">Add Employee</span>
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="max-w-[1500px] mx-auto px-4 sm:px-6 py-6">
        {tabs.length > 1 && (
          <div role="tablist" aria-label="Employee Management views" className="mb-5 flex gap-1 border-b border-amber-200">
            {tabs.map((t) => (
              <button
                key={t.id}
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setParams({ tab: t.id }, { replace: true })}
                className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${tab === t.id ? 'border-amber-800 text-amber-900' : 'border-transparent text-stone-500 hover:text-stone-800'}`}
              >
                {t.label}
                {t.id === 'dpr' && hasUnsaved(dprDrafts) && (
                  <span className="ml-1.5 inline-block h-2 w-2 rounded-full bg-amber-600" aria-label="unsaved changes" title="Unsaved DPR changes" />
                )}
              </button>
            ))}
          </div>
        )}

        {tab === 'esi' && (
          <EsiSettingsPanel employees={employees.data} loading={employees.isLoading}
            error={employees.isError ? (employees.error as Error).message : null} esi={esi} />
        )}
        {tab === 'dpr' && <DprSettingsPanel />}

        {tab === 'systems' && (<>
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <div className="flex rounded-lg border border-amber-200 bg-white p-0.5" role="group" aria-label="Which people">
            {views.map((v) => (
              <button
                key={v.id}
                aria-pressed={view === v.id}
                onClick={() => setView(v.id)}
                className={`rounded-md px-3 py-1.5 text-xs whitespace-nowrap ${view === v.id ? 'bg-amber-800 text-white' : 'text-stone-600 hover:bg-amber-50'}`}
              >
                {v.label}{isLoading ? '' : ` (${inView(v.id).length})`}
              </button>
            ))}
          </div>
          <Input
            placeholder="Search name, email or code"
            aria-label="Search people"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full sm:w-60 bg-white"
          />
          <Select value={roleFilter} onValueChange={setRoleFilter}>
            <SelectTrigger className="w-full sm:w-44 bg-white" aria-label="Filter by role"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All roles</SelectItem>
              {Object.entries(ROLE_LABELS).map(([id, label]) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
          {showAccess && (
            <Select value={system} onValueChange={(v) => setSystem(v as SystemId | 'all')}>
              <SelectTrigger className="w-full sm:w-48 bg-white" aria-label="Filter by system"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All systems</SelectItem>
                {SYSTEMS.map((s) => <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
        </div>

        {showAccess && (
          <p className="mb-4 text-xs text-stone-500">
            {view === 'removed' ? (
              <>Removed people cannot open the Hub. Only Finance, CPS and Marketing are checked here, because they keep their own accounts.</>
            ) : (
              <>
                <strong className="font-medium">Tile only:</strong> the Hub shows the tile, but there is no working account in that system.{' '}
                <strong className="font-medium">Tile off:</strong> the account works, but the Hub does not show the tile.
              </>
            )}
          </p>
        )}
        {accessFailed && (
          <div role="alert" className="mb-4 rounded-xl border border-amber-200 bg-white p-3 text-sm text-amber-900">
            System access could not be loaded: {(accessList.error as { message?: string }).message ?? 'unknown error'}
          </div>
        )}

        {listError ? (
          <div role="alert" className="rounded-xl border border-red-200 bg-white p-6 text-sm text-red-700">
            The list could not be loaded: {listError.message ?? 'unknown error'}
          </div>
        ) : isLoading ? (
          <div className="rounded-xl border border-gray-100 bg-white p-8 text-center text-sm text-stone-400">Loading employees...</div>
        ) : shown.length === 0 ? (
          <div className="rounded-xl border border-gray-100 bg-white p-8 text-center text-sm text-stone-400">
            No one here matches{matching.length > 0 ? '. Look under the other tabs above.' : ''}
          </div>
        ) : (
          <>
            {/* Laptop: one row per person. Name and actions stay in view when scrolled sideways. */}
            <div className="hidden lg:block overflow-auto max-h-[calc(100vh-220px)] rounded-xl border border-gray-100 bg-white">
              <table className="w-full text-sm border-separate border-spacing-0">
                <thead>
                  <tr>
                    <th scope="col" className={`${th} left-0 z-20 pl-4`}>Name</th>
                    {showAccess && SYSTEMS.map((s) => <th key={s.id} scope="col" className={th}>{s.label}</th>)}
                    <th scope="col" className={th}>Activity</th>
                    {isAdmin && <th scope="col" className={`${th} right-0 z-20`}>Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((p) => (
                    <tr key={p.id} className="align-top">
                      <th scope="row" className={`${td} sticky left-0 z-10 bg-white pl-4 text-left font-normal min-w-[220px] max-w-[270px]`}><Who p={p} /></th>
                      {showAccess && SYSTEMS.map((s) => (
                        <td key={s.id} className={`${td} whitespace-nowrap`}>{p.access && <AccessMark access={p.access[s.id]} />}</td>
                      ))}
                      <td className={td}><Activity p={p} /></td>
                      {isAdmin && <td className={`${td} sticky right-0 z-10 bg-white`}>{actions(p)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Phone and tablet: one card per person, only the systems they have */}
            <ul className="lg:hidden grid gap-3 sm:grid-cols-2">
              {shown.map((p) => {
                const has = p.access ? SYSTEMS.filter((s) => p.access![s.id].state !== 'no') : []
                return (
                  <li key={p.id} className="flex flex-col rounded-xl border border-gray-100 bg-white p-4">
                    <Who p={p} />
                    {p.access && (
                      <dl className="mt-3 space-y-1.5">
                        {has.map((s) => (
                          <div key={s.id} className="flex items-center justify-between gap-3">
                            <dt className="text-xs text-stone-600">{s.label}</dt>
                            <dd><AccessMark access={p.access![s.id]} /></dd>
                          </div>
                        ))}
                        {!has.length && <div className="text-xs text-stone-400">No access found</div>}
                      </dl>
                    )}
                    <div className="mt-3 mb-2 border-t border-gray-100 pt-2"><Activity p={p} /></div>
                    <div className="mt-auto -ml-2">{actions(p)}</div>
                  </li>
                )
              })}
            </ul>
          </>
        )}
        </>)}
      </main>
    </div>
  )
}
