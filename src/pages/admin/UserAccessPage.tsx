import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, ArrowLeft, Check, RefreshCw } from 'lucide-react'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../hooks/useAuth'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { SYSTEMS, accessFor, problemsFor, roleName, type Access, type SystemId, type UserAccessRow } from '../../lib/userAccess'

type View = 'active' | 'attention' | 'removed'

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: '2-digit', timeZone: 'Asia/Kolkata' }) : 'Never'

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

function Problems({ list }: { list: string[] }) {
  if (!list.length) return null
  return (
    <ul className="mt-1 space-y-0.5">
      {list.map((p) => (
        <li key={p} className="flex items-start gap-1 text-xs text-amber-800">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden="true" /> {p}
        </li>
      ))}
    </ul>
  )
}

export function UserAccessPage() {
  const navigate = useNavigate()
  const { isAdmin } = useAuth()
  const [search, setSearch] = useState('')
  const [system, setSystem] = useState<SystemId | 'all'>('all')
  const [view, setView] = useState<View>('active')

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['user-access-list'],
    queryFn: async () => {
      const { data, error } = await supabase.rpc('user_access_list')
      if (error) throw error
      return (data ?? []) as UserAccessRow[]
    },
  })

  const people = useMemo(
    () => (data ?? []).map((u) => ({
      u,
      access: Object.fromEntries(SYSTEMS.map((s) => [s.id, accessFor(u, s.id)])) as Record<SystemId, Access>,
      problems: problemsFor(u),
    })),
    [data],
  )

  const inView = (v: View) =>
    people.filter((p) => (v === 'attention' ? p.problems.length > 0 : v === 'active' ? p.u.active : !p.u.active))

  const q = search.trim().toLowerCase()
  const shown = inView(view).filter(({ u, access }) =>
    (system === 'all' || access[system].state !== 'no') &&
    (!q || [u.name, u.email, u.code, u.designation].some((t) => t?.toLowerCase().includes(q))))

  const views: { id: View; label: string }[] = [
    { id: 'active', label: 'Active' },
    { id: 'attention', label: 'Needs attention' },
    { id: 'removed', label: 'Removed' },
  ]
  const nameOf = (u: UserAccessRow) =>
    isAdmin
      ? <button className="text-left font-medium text-stone-800 hover:text-amber-800 hover:underline" onClick={() => navigate(`/admin/employees/${u.id}/edit`)}>{u.name}</button>
      : <span className="font-medium text-stone-800">{u.name}</span>
  const subtitle = (u: UserAccessRow) => [u.code, u.designation ?? roleName(u.role)].filter(Boolean).join(' · ')

  return (
    <div className="min-h-screen bg-amber-50">
      <header className="bg-white border-b border-gray-100 px-4 sm:px-6 py-4">
        <div className="max-w-[1400px] mx-auto flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <Button variant="ghost" size="sm" onClick={() => navigate('/dashboard')}>
              <ArrowLeft size={14} className="mr-1" /> Dashboard
            </Button>
            <h1 className="font-semibold text-stone-800 truncate">All Users & Access</h1>
          </div>
          <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isFetching} aria-label="Refresh">
            <RefreshCw size={14} className={isFetching ? 'animate-spin' : ''} />
            <span className="hidden sm:inline ml-1.5">Refresh</span>
          </Button>
        </div>
      </header>

      <main className="max-w-[1400px] mx-auto px-4 sm:px-6 py-6">
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <div className="flex rounded-lg border border-amber-200 bg-white p-0.5" role="group" aria-label="Which users">
            {views.map((v) => (
              <button
                key={v.id}
                aria-pressed={view === v.id}
                onClick={() => setView(v.id)}
                className={`rounded-md px-3 py-1.5 text-xs whitespace-nowrap ${view === v.id ? 'bg-amber-800 text-white' : 'text-stone-600 hover:bg-amber-50'}`}
              >
                {v.label}{data ? ` (${inView(v.id).length})` : ''}
              </button>
            ))}
          </div>
          <Input
            placeholder="Search name, email or code"
            aria-label="Search users"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full sm:w-64 bg-white"
          />
          <Select value={system} onValueChange={(v) => setSystem(v as SystemId | 'all')}>
            <SelectTrigger className="w-full sm:w-52 bg-white" aria-label="Filter by system"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All systems</SelectItem>
              {SYSTEMS.map((s) => <SelectItem key={s.id} value={s.id}>{s.label}</SelectItem>)}
            </SelectContent>
          </Select>
          {data && <div className="text-sm text-stone-500 sm:ml-auto">{shown.length} shown</div>}
        </div>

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

        {error ? (
          <div role="alert" className="rounded-xl border border-red-200 bg-white p-6 text-sm text-red-700">
            The user list could not be loaded: {(error as { message?: string }).message ?? 'unknown error'}
          </div>
        ) : isLoading ? (
          <div className="rounded-xl border border-gray-100 bg-white p-8 text-center text-sm text-stone-400">Loading users...</div>
        ) : shown.length === 0 ? (
          <div className="rounded-xl border border-gray-100 bg-white p-8 text-center text-sm text-stone-400">No users match</div>
        ) : (
          <>
            {/* Laptop: one row per person, one column per system */}
            <div className="hidden lg:block overflow-auto max-h-[calc(100vh-230px)] rounded-xl border border-gray-100 bg-white">
              <table className="w-full text-sm border-separate border-spacing-0">
                <thead>
                  <tr>
                    <th scope="col" className="sticky top-0 left-0 z-20 bg-gray-50 border-b border-gray-100 px-4 py-3 text-left text-xs font-medium text-stone-500">Name</th>
                    {SYSTEMS.map((s) => (
                      <th key={s.id} scope="col" className="sticky top-0 z-10 bg-gray-50 border-b border-gray-100 px-3 py-3 text-left text-xs font-medium text-stone-500">{s.label}</th>
                    ))}
                    <th scope="col" className="sticky top-0 z-10 bg-gray-50 border-b border-gray-100 px-3 py-3 text-left text-xs font-medium text-stone-500">Last login</th>
                    <th scope="col" className="sticky top-0 z-10 bg-gray-50 border-b border-gray-100 px-3 py-3 text-left text-xs font-medium text-stone-500">Last punch</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map(({ u, access, problems }) => (
                    <tr key={u.id} className="align-top">
                      <th scope="row" className="sticky left-0 z-10 bg-white border-b border-gray-100 px-4 py-2.5 text-left font-normal min-w-[230px] max-w-[280px]">
                        {nameOf(u)}
                        <div className="text-xs text-stone-500">{subtitle(u)}</div>
                        <div className="text-xs text-stone-400 break-all">{u.email}</div>
                        <Problems list={problems} />
                      </th>
                      {SYSTEMS.map((s) => (
                        <td key={s.id} className="border-b border-gray-100 px-3 py-2.5 whitespace-nowrap"><AccessMark access={access[s.id]} /></td>
                      ))}
                      <td className="border-b border-gray-100 px-3 py-2.5 whitespace-nowrap text-xs text-stone-500">{when(u.last_login)}</td>
                      <td className="border-b border-gray-100 px-3 py-2.5 whitespace-nowrap text-xs text-stone-500">{when(u.last_punch)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Phone and tablet: one card per person, only the systems they have */}
            <ul className="lg:hidden grid gap-3 sm:grid-cols-2">
              {shown.map(({ u, access, problems }) => {
                const has = SYSTEMS.filter((s) => access[s.id].state !== 'no')
                return (
                  <li key={u.id} className="rounded-xl border border-gray-100 bg-white p-4">
                    {nameOf(u)}
                    <div className="text-xs text-stone-500">{subtitle(u)}</div>
                    <div className="text-xs text-stone-400 break-all">{u.email}</div>
                    <Problems list={problems} />
                    <dl className="mt-3 space-y-1.5">
                      {has.map((s) => (
                        <div key={s.id} className="flex items-center justify-between gap-3">
                          <dt className="text-xs text-stone-600">{s.label}</dt>
                          <dd><AccessMark access={access[s.id]} /></dd>
                        </div>
                      ))}
                      {!has.length && <div className="text-xs text-stone-400">No access found</div>}
                    </dl>
                    <div className="mt-3 border-t border-gray-100 pt-2 text-xs text-stone-400">
                      Last login {when(u.last_login)} · Last punch {when(u.last_punch)}
                    </div>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </main>
    </div>
  )
}
