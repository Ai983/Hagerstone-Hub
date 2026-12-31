// The ESI tab of Employee Management: who may fill in the ESI form ("ESI Form")
// and who may work with the reports ("ESI Access"). Admins only; the server
// checks every change. Saving behaviour is in lib/esiPermissions.ts.
import { useState } from 'react'
import { ROLE_LABELS } from '../../config/roles'
import type { useEsiPermissions } from '../../lib/esiPermissions'
import type { Employee, RoleId } from '../../types'
import { Input } from '../ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { EsiSwitch } from './EsiPermissions'

const FILTERS = {
  all: 'All ESI permissions',
  form_on: 'ESI Form enabled',
  form_off: 'ESI Form disabled',
  access_on: 'ESI Access allowed',
  access_off: 'ESI Access denied',
} as const
type Filter = keyof typeof FILTERS

const th = 'border-b border-gray-100 bg-gray-50 px-4 py-3 text-left text-xs font-medium text-stone-500'
// On a phone each row becomes a card; on wider screens it is an ordinary table row.
const td = 'flex items-center justify-between gap-3 px-4 py-1.5 md:table-cell md:border-b md:border-gray-100 md:py-2.5'

export function EsiSettingsPanel({ employees, loading, error, esi }: {
  /** Undefined until loaded. Removed people are left out here. */
  employees: Employee[] | undefined
  loading: boolean
  error: string | null
  esi: ReturnType<typeof useEsiPermissions>
}) {
  const [search, setSearch] = useState('')
  const [role, setRole] = useState('all')
  const [filter, setFilter] = useState<Filter>('all')

  const active = (employees ?? []).filter((e) => e.is_active)
  const q = search.trim().toLowerCase()
  const shown = active.filter((e) =>
    (role === 'all' || e.role === role) &&
    (!q || [e.name, e.employee_code].some((t) => t?.toLowerCase().includes(q))) &&
    (filter === 'all' || esi.value(e.id, filter.startsWith('form') ? 'form' : 'access') === filter.endsWith('_on')))

  const message = (text: React.ReactNode, tone = 'text-stone-400') => (
    <div className={`rounded-xl border border-gray-100 bg-white p-8 text-center text-sm ${tone}`}>{text}</div>
  )

  const control = (e: Employee, kind: 'form' | 'access', label: string, on: string, off: string) => {
    const value = esi.value(e.id, kind)
    return (
      <td className={td}>
        <span className="text-xs text-stone-600 md:hidden">{label}</span>
        <span className="inline-flex items-center gap-2">
          <EsiSwitch esi={esi} person={{ id: e.id, name: e.name, active: e.is_active }} kind={kind} />
          <span className={`w-14 text-xs ${value ? 'font-medium text-green-700' : 'text-stone-400'}`}>{value ? on : off}</span>
        </span>
      </td>
    )
  }

  // Never draw a switch before the saved value is known: "off" would be a guess.
  if (error) return message(<span role="alert">Could not load the employee list: {error}</span>, 'text-red-700')
  if (esi.error) {
    return message(
      <span role="alert">ESI permissions could not be loaded: {esi.error}{' '}
        <button className="underline" onClick={esi.retry}>Retry</button></span>, 'text-amber-900')
  }
  if (loading || !employees || !esi.ready) return message('Loading ESI permissions...')

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Input placeholder="Search name or employee code" aria-label="Search ESI employees" value={search}
          onChange={(e) => setSearch(e.target.value)} className="w-full bg-white sm:w-64" />
        <Select value={filter} onValueChange={(v) => setFilter(v as Filter)}>
          <SelectTrigger className="w-full bg-white sm:w-52" aria-label="Filter by ESI permission"><SelectValue /></SelectTrigger>
          <SelectContent>
            {Object.entries(FILTERS).map(([id, label]) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={role} onValueChange={setRole}>
          <SelectTrigger className="w-full bg-white sm:w-44" aria-label="Filter ESI list by role"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All roles</SelectItem>
            {Object.entries(ROLE_LABELS).map(([id, label]) => <SelectItem key={id} value={id}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="flex-1" />
        <span className="text-sm text-stone-500">{shown.length} employee{shown.length === 1 ? '' : 's'}</span>
      </div>

      {shown.length === 0 ? message('No employees match') : (
        <div className="md:overflow-hidden md:rounded-xl md:border md:border-gray-100 md:bg-white">
          <table className="block w-full text-sm md:table md:border-separate md:border-spacing-0">
            <thead className="hidden md:table-header-group">
              <tr>
                <th scope="col" className={th}>Employee</th>
                <th scope="col" className={th}>ESI Form</th>
                <th scope="col" className={th}>ESI Access</th>
              </tr>
            </thead>
            <tbody className="block space-y-2 md:table-row-group">
              {shown.map((e) => (
                <tr key={e.id} className="block rounded-xl border border-gray-100 bg-white py-2 md:table-row">
                  <th scope="row" className="block px-4 py-1.5 text-left font-normal md:table-cell md:border-b md:border-gray-100 md:py-2.5">
                    <div className="font-medium text-stone-800">{e.name}</div>
                    <div className="text-xs text-stone-500">
                      {[e.employee_code, ROLE_LABELS[e.role as RoleId] ?? e.role].filter(Boolean).join(' · ')}
                    </div>
                  </th>
                  {control(e, 'form', 'ESI Form', 'Enabled', 'Disabled')}
                  {control(e, 'access', 'ESI Access', 'Allowed', 'Denied')}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}
