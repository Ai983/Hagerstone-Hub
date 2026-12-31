// The DPR tab of Employee Management (it was the page /dpr). Admins only; the
// public.dpr_admin_* functions check again on the server.
import { useEffect, useMemo, useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Save } from 'lucide-react'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table'
import { SiteMultiSelect } from './SiteMultiSelect'
import {
  DPR_TYPE_LABELS, fetchDprSettings, fetchDprSites, isSettingChanged, saveDprSettings,
  type DprSettingChange, type DprSettingRow, type DprType,
} from '../../lib/dpr'
import { hasUnsaved, useDprDrafts, type DprDraft } from '../../lib/dprDrafts'
import { useAuth } from '../../hooks/useAuth'

const asChange = (id: string, d: Omit<DprDraft, 'changed'>): DprSettingChange => ({
  employee_id: id,
  dpr_enabled: d.dpr_enabled,
  dpr_type: d.dpr_type,
  is_incharge: d.is_incharge,
  site_ids: d.is_incharge ? d.site_ids : [],
})

// On a phone each row becomes a card; on wider screens it is an ordinary table row.
const cell = 'flex items-center justify-between gap-3 py-1.5 md:table-cell md:py-2'
const phoneLabel = 'text-xs text-stone-600 md:hidden'

export function DprSettingsPanel() {
  const queryClient = useQueryClient()
  const { employee: me } = useAuth()
  const [search, setSearch] = useState('')
  const [enabledFilter, setEnabledFilter] = useState('all')
  const [typeFilter, setTypeFilter] = useState('all')
  // Unsaved edits, keyed by employee id. A row not in here shows what is saved.
  const [drafts, setDrafts] = useDprDrafts(me?.id ?? '')
  const [showErrors, setShowErrors] = useState(false)

  const unsaved = hasUnsaved(drafts)
  useEffect(() => {
    if (!unsaved) return
    // Runs when the tab or page is left with edits still waiting to be saved.
    return () => {
      if (window.location.pathname !== '/admin/employees' || !window.location.search.includes('tab=dpr')) {
        toast.info('Unsaved DPR changes are kept. Open the DPR tab to save or discard them.', { id: 'dpr-unsaved' })
      }
    }
  }, [unsaved])

  const settings = useQuery({ queryKey: ['dpr-settings'], queryFn: fetchDprSettings })
  const sites = useQuery({ queryKey: ['dpr-sites'], queryFn: fetchDprSites })
  const rows = useMemo(() => settings.data ?? [], [settings.data])

  const current = (r: DprSettingRow): Omit<DprDraft, 'changed'> => drafts[r.employee_id] ?? r
  const edit = (r: DprSettingRow, patch: Partial<DprDraft>) =>
    setDrafts((d) => {
      const next = { ...(d[r.employee_id] ?? r), ...patch }
      const draft: DprDraft = {
        dpr_enabled: next.dpr_enabled, dpr_type: next.dpr_type, is_incharge: next.is_incharge, site_ids: next.site_ids,
        changed: isSettingChanged(r, asChange(r.employee_id, next)),
      }
      return { ...d, [r.employee_id]: draft }
    })
  const discard = () => { setDrafts(() => ({})); setShowErrors(false) }

  const changes: DprSettingChange[] = useMemo(() => rows.flatMap((r) => {
    const d = drafts[r.employee_id]
    if (!d) return []
    const next = asChange(r.employee_id, d)
    return isSettingChanged(r, next) ? [next] : []
  }), [rows, drafts])

  // An in-charge with no site would have nothing to read; the server refuses it too.
  const missingSites = changes.filter((c) => c.is_incharge && c.site_ids.length === 0)

  const save = useMutation({
    mutationFn: () => saveDprSettings(changes),
    onSuccess: async (n) => {
      await queryClient.invalidateQueries({ queryKey: ['dpr-settings'] })
      discard()
      toast.success(`DPR settings saved for ${n} employee${n === 1 ? '' : 's'}`)
    },
    // The save is one transaction: on any error nothing was changed, and the
    // edits stay on screen so they can be corrected and saved again.
    onError: (e: Error) => toast.error(`Nothing was saved. ${e.message}`),
  })

  const onSave = () => {
    if (missingSites.length > 0) {
      setShowErrors(true)
      toast.error('Choose at least one site for every Project In-charge')
      return
    }
    save.mutate()
  }

  const filtered = rows.filter((r) => {
    const c = current(r)
    const q = search.trim().toLowerCase()
    if (q && ![r.name, r.employee_code].some((t) => t?.toLowerCase().includes(q))) return false
    if (enabledFilter === 'enabled' && !c.dpr_enabled) return false
    if (enabledFilter === 'disabled' && c.dpr_enabled) return false
    if (typeFilter !== 'all' && !(c.dpr_enabled && c.dpr_type === typeFilter)) return false
    return true
  })

  return (
    <div className="pb-24">
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <Input
          placeholder="Search name or employee code"
          aria-label="Search DPR employees"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full sm:w-64 bg-white"
        />
        <Select value={enabledFilter} onValueChange={setEnabledFilter}>
          <SelectTrigger className="w-full sm:w-52 bg-white" aria-label="Filter by DPR status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Enabled and disabled</SelectItem>
            <SelectItem value="enabled">DPR enabled</SelectItem>
            <SelectItem value="disabled">DPR disabled</SelectItem>
          </SelectContent>
        </Select>
        <Select value={typeFilter} onValueChange={setTypeFilter}>
          <SelectTrigger className="w-full sm:w-40 bg-white" aria-label="Filter by DPR type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All DPR types</SelectItem>
            <SelectItem value="site">Site DPR</SelectItem>
            <SelectItem value="office">Office DPR</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex-1" />
        <div className="text-sm text-stone-500">{filtered.length} employees</div>
      </div>

      <div className="md:bg-white md:rounded-xl md:border md:border-gray-100 md:overflow-x-auto">
        <Table className="block md:table">
          <TableHeader className="hidden md:table-header-group">
            <TableRow className="bg-gray-50">
              <TableHead className="text-xs font-medium">Employee</TableHead>
              <TableHead className="text-xs font-medium">DPR</TableHead>
              <TableHead className="text-xs font-medium">DPR Type</TableHead>
              <TableHead className="text-xs font-medium">Project Incharge</TableHead>
              <TableHead className="text-xs font-medium">Assigned Sites</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="block space-y-2 md:table-row-group md:space-y-0">
            {settings.isLoading ? (
              <TableRow className="block bg-white md:table-row"><TableCell colSpan={5} className="block md:table-cell text-center py-8 text-stone-400 text-sm">Loading DPR settings...</TableCell></TableRow>
            ) : settings.isError ? (
              <TableRow className="block bg-white md:table-row"><TableCell colSpan={5} className="block md:table-cell text-center py-8 text-sm text-red-600">
                Could not load DPR settings: {(settings.error as Error).message}{' '}
                <button className="underline" onClick={() => settings.refetch()}>Retry</button>
              </TableCell></TableRow>
            ) : filtered.length === 0 ? (
              <TableRow className="block bg-white md:table-row"><TableCell colSpan={5} className="block md:table-cell text-center py-8 text-stone-400 text-sm">No employees found</TableCell></TableRow>
            ) : filtered.map((r) => {
              const c = current(r)
              const noSites = showErrors && c.is_incharge && c.site_ids.length === 0
              return (
                <TableRow key={r.employee_id} className={`block rounded-xl border border-gray-100 py-2 md:table-row md:rounded-none md:border-x-0 md:border-t-0 md:py-0 ${drafts[r.employee_id]?.changed ? 'bg-amber-100/60' : 'bg-white'}`}>
                  <TableCell className="block py-1.5 md:table-cell md:py-2">
                    <div className="font-medium text-sm text-stone-800">{r.name}</div>
                    <div className="text-xs text-stone-400">
                      {[r.employee_code, r.designation].filter(Boolean).join(' · ')}
                    </div>
                  </TableCell>
                  <TableCell className={cell}>
                    <span className={phoneLabel}>DPR</span>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={c.dpr_enabled}
                        onCheckedChange={(v) => edit(r, { dpr_enabled: v })}
                        aria-label={`DPR for ${r.name}`}
                      />
                      <span className={`w-14 text-xs ${c.dpr_enabled ? 'text-green-700 font-medium' : 'text-stone-400'}`}>
                        {c.dpr_enabled ? 'Enabled' : 'Disabled'}
                      </span>
                    </div>
                  </TableCell>
                  <TableCell className={cell}>
                    <span className={phoneLabel}>DPR Type</span>
                    <Select
                      value={c.dpr_type}
                      onValueChange={(v) => edit(r, { dpr_type: v as DprType })}
                      disabled={!c.dpr_enabled}
                    >
                      <SelectTrigger className="w-36 h-8 text-xs bg-white" aria-label={`DPR type for ${r.name}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="site">{DPR_TYPE_LABELS.site}</SelectItem>
                        <SelectItem value="office">{DPR_TYPE_LABELS.office}</SelectItem>
                      </SelectContent>
                    </Select>
                  </TableCell>
                  <TableCell className={cell}>
                    <span className={phoneLabel}>Project Incharge</span>
                    <Switch
                      checked={c.is_incharge}
                      onCheckedChange={(v) => edit(r, { is_incharge: v })}
                      aria-label={`Project In-charge: ${r.name}`}
                    />
                  </TableCell>
                  <TableCell className={`${cell} md:min-w-[220px]`}>
                    <span className={phoneLabel}>Assigned Sites</span>
                    {c.is_incharge ? (
                      <div className="min-w-0">
                        {sites.isLoading ? (
                          <span className="text-xs text-stone-400">Loading sites...</span>
                        ) : sites.isError ? (
                          <span className="text-xs text-red-600">
                            Could not load sites.{' '}
                            <button className="underline" onClick={() => sites.refetch()}>Retry</button>
                          </span>
                        ) : (
                          <SiteMultiSelect
                            sites={sites.data ?? []}
                            value={c.site_ids}
                            onChange={(ids) => edit(r, { site_ids: ids })}
                            label={r.name}
                            invalid={noSites}
                          />
                        )}
                        {noSites && <div className="text-xs text-red-600 mt-1">Choose at least one site</div>}
                      </div>
                    ) : (
                      <span className="text-xs text-stone-300">—</span>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>

      {/* Save bar — always reachable, on a phone too */}
      <div className="fixed bottom-0 inset-x-0 z-20 bg-white/95 backdrop-blur border-t border-gray-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          <span className="text-sm text-stone-500">
            {changes.length === 0 ? 'No unsaved changes' : `${changes.length} unsaved change${changes.length === 1 ? '' : 's'}`}
          </span>
          <div className="flex items-center gap-2">
            {changes.length > 0 && (
              <Button variant="ghost" size="sm" disabled={save.isPending} onClick={discard}>
                Discard
              </Button>
            )}
            <Button
              onClick={onSave}
              disabled={changes.length === 0 || save.isPending}
              className="bg-amber-800 hover:bg-amber-700 text-sm"
            >
              <Save size={14} className="mr-2" />
              {save.isPending ? 'Saving…' : 'Save Settings'}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}
