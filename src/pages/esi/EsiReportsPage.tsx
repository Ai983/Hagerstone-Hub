import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ChevronDown, ChevronRight, Download, Eye, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Badge } from '../../components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { EsiDetails } from '../../components/esi/EsiDetails'
import { EsiDocumentView } from '../../components/esi/EsiDocumentView'
import { useAuth } from '../../hooks/useAuth'
import {
  ESI_PRIVATE_QUERY, EsiError, fetchEsiDetail, fetchEsiExport, fetchEsiReports, istDay, reopenEsiForm, setEsiFormKind,
  useEsiAccess, type EsiReportRow,
} from '../../lib/esi'
import { downloadEsiWorkbook } from '../../lib/esiExcel'
import { DOCUMENTS, todayIst } from '../../lib/esiForm'

function StatusBadge({ status }: { status: EsiReportRow['status'] }) {
  return status === 'submitted'
    ? <Badge className="bg-green-100 text-green-800 hover:bg-green-100 border-transparent">Submitted</Badge>
    : <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100 border-transparent">Reopened for correction</Badge>
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

interface Group {
  id: string
  name: string
  code: string | null
  active: boolean
  total: number
  rows: EsiReportRow[]
}

/** Supervisors in the order the server sent them, each with their labourers. */
function groupBySupervisor(rows: EsiReportRow[], shown: Set<EsiReportRow>): Group[] {
  const groups = new Map<string, Group>()
  for (const r of rows) {
    let g = groups.get(r.supervisor_id)
    if (!g) {
      g = { id: r.supervisor_id, name: r.supervisor_name, code: r.supervisor_code, active: r.supervisor_active, total: 0, rows: [] }
      groups.set(r.supervisor_id, g)
    }
    g.total++
    if (shown.has(r)) g.rows.push(r)
  }
  return [...groups.values()]
}

export function EsiReportsPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { employee } = useAuth()
  const access = useEsiAccess()
  const isAdmin = !!access.data?.is_admin // ESI admin, as the server sees it
  // Admins and "ESI Access" may export and reopen. The server checks every call.
  const canManage = !!(access.data?.is_admin || access.data?.can_view)
  const [search, setSearch] = useState('')
  const [supervisor, setSupervisor] = useState('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [status, setStatus] = useState('all')
  const [opened, setOpened] = useState<Set<string>>(new Set())
  const [viewing, setViewing] = useState<EsiReportRow | null>(null)
  const [exporting, setExporting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState<string | null>(null) // null: reason box closed

  const rangeOk = !from || !to || from <= to
  const reports = useQuery({
    queryKey: ['esi-reports', employee?.id, from, to],
    queryFn: () => fetchEsiReports(from, to),
    enabled: rangeOk,
    ...ESI_PRIVATE_QUERY,
    refetchOnWindowFocus: 'always',
  })
  // On any error (including access just revoked) show nothing that was loaded before.
  const rows = reports.isError ? [] : reports.data ?? []
  const labour = rows.filter((r) => r.kind === 'labour')
  const earlier = rows.filter((r) => r.kind !== 'labour')

  const detail = useQuery({
    queryKey: ['esi-detail', employee?.id, viewing?.submission_id],
    queryFn: () => fetchEsiDetail(viewing!.submission_id),
    enabled: !!viewing,
    ...ESI_PRIVATE_QUERY,
    refetchOnWindowFocus: 'always',
  })

  const q = search.trim().toLowerCase()
  const matches = (r: EsiReportRow) =>
    (supervisor === 'all' || r.supervisor_id === supervisor) &&
    (status === 'all' || r.status === status) &&
    (!q || r.labour_name.toLowerCase().includes(q))
  const filtered = labour.filter(matches)
  const groups = groupBySupervisor(labour, new Set(filtered)).filter((g) => g.rows.length)
  const supervisors = groupBySupervisor(rows, new Set())
  const exportable = filtered.filter((r) => r.status === 'submitted')
  const waiting = filtered.length - exportable.length
  // A search or status choice is about labourers, so show them without another click.
  const isOpen = (id: string) => opened.has(id) || !!q || status !== 'all'
  const toggle = (id: string) => setOpened((s) => {
    const next = new Set(s)
    if (!next.delete(id)) next.add(id)
    return next
  })

  // A refusal means access has changed: ask again, and drop what is on screen.
  const recheckIfRefused = (e: unknown) => {
    if (!(e instanceof EsiError) || e.code !== '42501') return
    queryClient.invalidateQueries({ queryKey: ['esi-access'] })
    queryClient.invalidateQueries({ queryKey: ['esi-reports'] })
    close()
  }
  const close = () => { setViewing(null); setReason(null) }
  // The server refuses both; this only avoids offering a button that cannot work.
  const noReopen = (r: EsiReportRow) =>
    r.supervisor_id === employee?.id ? 'You cannot reopen a form you submitted. Ask an admin or another person with ESI Access.'
    : !r.supervisor_active ? 'This supervisor has been removed, so the form cannot be reopened.'
    : null

  const exportRows = async (ids: string[], filename: string) => {
    setExporting(true)
    try {
      const records = await fetchEsiExport(ids)
      if (!records.length) throw new Error('There is nothing to export.')
      await downloadEsiWorkbook(records, filename)
      // Never let a row go missing quietly.
      if (records.length < ids.length) {
        toast.warning(`Exported ${records.length} of ${plural(ids.length, 'labourer')}. The others were reopened for correction a moment ago.`)
        queryClient.invalidateQueries({ queryKey: ['esi-reports'] })
      } else toast.success(`Exported ${plural(records.length, 'labourer')}`)
    } catch (e) {
      toast.error(`Export failed: ${(e as Error).message}`)
      recheckIfRefused(e)
    } finally {
      setExporting(false)
    }
  }
  const exportOne = (r: EsiReportRow) => exportRows([r.submission_id], `ESI_labour_${r.submission_id.slice(0, 8)}_${todayIst()}.xlsx`)

  /** Saves a change to the open form, then reads the list again. */
  const change = async (save: () => Promise<void>) => {
    setBusy(true)
    try {
      await save()
      close()
    } catch (e) {
      toast.error((e as Error).message)
      recheckIfRefused(e)
    } finally {
      setBusy(false)
      queryClient.invalidateQueries({ queryKey: ['esi-reports'] })
    }
  }
  const reopen = (row: EsiReportRow) => {
    if (!reason?.trim()) return
    return change(async () => {
      const { form_enabled } = await reopenEsiForm(row.submission_id, reason)
      if (form_enabled) toast.success(`${row.supervisor_name} can now correct the form of ${row.labour_name}`)
      else toast.warning(`Reopened, but ESI Form is switched off for ${row.supervisor_name}. Ask an admin to switch it on in Employee Management.`)
    })
  }
  const setKind = (row: EsiReportRow, kind: 'labour' | 'self') => change(async () => {
    await setEsiFormKind(row.submission_id, kind)
    toast.success(kind === 'labour' ? 'Now counted as a labourer' : 'Kept as the submitter’s own form')
  })

  const labourRow = (r: EsiReportRow) => (
    <li key={r.submission_id} data-testid="esi-report-labour" className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-gray-100 px-4 py-3">
      <div className="min-w-0 flex-1 basis-48">
        <div className="break-words text-sm font-medium text-stone-800">{r.labour_name}</div>
        <div className="text-xs text-stone-500">
          Submitted {istDay(r.submitted_at)}
          {r.kind !== 'labour' && ` by ${r.supervisor_name}`}
        </div>
        {r.duplicate_attempts > 0 && (
          <div className="mt-0.5 text-xs text-red-700">
            Another supervisor also tried to enter this Aadhaar number. Check who the labourer works under.
          </div>
        )}
      </div>
      {r.kind === 'self' && <Badge variant="outline">Submitter’s own form</Badge>}
      {r.kind === 'unconfirmed' && <Badge variant="outline">Not confirmed</Badge>}
      <StatusBadge status={r.status} />
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" className="h-8 text-xs whitespace-nowrap" onClick={() => setViewing(r)}>
          <Eye size={12} className="mr-1" /> View Details
        </Button>
        {canManage && r.status === 'submitted' && !noReopen(r) && (
          <Button variant="outline" size="sm" className="h-8 text-xs whitespace-nowrap" aria-label={`Reopen for correction: ${r.labour_name}`}
            onClick={() => { setViewing(r); setReason('') }}>
            <RotateCcw size={12} className="mr-1" /> Reopen
          </Button>
        )}
        {canManage && r.status === 'submitted' && r.kind === 'labour' && (
          <Button variant="outline" size="sm" className="h-8 text-xs whitespace-nowrap" disabled={exporting}
            aria-label={`Export to Excel: ${r.labour_name}`} onClick={() => exportOne(r)}>
            <Download size={12} className="mr-1" /> Excel
          </Button>
        )}
      </div>
    </li>
  )

  const message = (text: React.ReactNode, tone = 'text-stone-400') => (
    <div className={`rounded-xl border border-gray-100 bg-white p-8 text-center text-sm ${tone}`}>{text}</div>
  )

  return (
    <div className="min-h-screen bg-amber-50">
      <header className="bg-white border-b border-gray-100 px-4 sm:px-6 py-4">
        <div className="max-w-5xl mx-auto flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={() => navigate(isAdmin ? '/admin/employees?tab=esi' : '/dashboard')}>
            <ArrowLeft size={14} className="mr-1" /> {isAdmin ? 'Employee Management' : 'Dashboard'}
          </Button>
          <span className="text-stone-300 hidden sm:inline">|</span>
          <h1 className="font-semibold text-stone-800">ESI Reports</h1>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
        {!isAdmin && <p className="text-sm text-stone-500 mb-4">Submitted ESI forms. Details cannot be edited here.</p>}
        <div className="flex flex-wrap items-end gap-3 mb-4">
          <Input placeholder="Search labour name" aria-label="Search labour name" value={search}
            onChange={(e) => setSearch(e.target.value)} className="bg-white w-full sm:w-56" />
          <Select value={supervisor} onValueChange={setSupervisor}>
            <SelectTrigger className="w-full bg-white sm:w-56" aria-label="Filter by supervisor"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All supervisors</SelectItem>
              {supervisors.map((g) => <SelectItem key={g.id} value={g.id}>{[g.name, g.code].filter(Boolean).join(' · ')}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-full bg-white sm:w-52" aria-label="Filter by status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="submitted">Submitted</SelectItem>
              <SelectItem value="reopened">Reopened for correction</SelectItem>
            </SelectContent>
          </Select>
          <label className="text-xs text-stone-500">
            Submitted from
            <Input type="date" value={from} max={to || todayIst()} onChange={(e) => setFrom(e.target.value)} className="bg-white w-40 mt-1" />
          </label>
          <label className="text-xs text-stone-500">
            Submitted to
            <Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="bg-white w-40 mt-1" />
          </label>
          <div className="flex-1" />
          <span data-testid="esi-total" className="text-sm text-stone-500">
            {plural(filtered.length, 'labourer')} · {plural(groups.length, 'supervisor')}
          </span>
          {canManage && (
            <Button size="sm" className="bg-amber-800 hover:bg-amber-700" disabled={exporting || !exportable.length}
              onClick={() => exportRows(exportable.map((r) => r.submission_id), `ESI_labour_details_${todayIst()}.xlsx`)}>
              <Download size={14} className="mr-1.5" /> {exporting ? 'Exporting...' : `Export to Excel (${exportable.length})`}
            </Button>
          )}
        </div>
        {canManage && waiting > 0 && (
          <p data-testid="esi-left-out" className="mb-4 text-xs text-amber-800">
            {plural(waiting, 'form')} reopened for correction {waiting === 1 ? 'is' : 'are'} left out of the Excel file until submitted again.
          </p>
        )}

        {!rangeOk ? message('Choose a valid date range')
          : reports.isLoading ? message('Loading ESI forms...')
          : reports.isError ? message(
            <span role="alert">Could not load ESI forms: {(reports.error as Error).message}{' '}
              <button className="underline" onClick={() => reports.refetch()}>Retry</button></span>, 'text-red-600')
          : groups.length === 0 ? message('No labour forms for this selection')
          : (
            <div className="overflow-hidden rounded-xl border border-gray-100 bg-white">
              <div className="flex justify-between bg-gray-50 px-4 py-3 text-xs font-medium text-stone-500">
                <span>Supervisor</span><span>Total Labourers</span>
              </div>
              {groups.map((g) => (
                <section key={g.id} data-testid="esi-supervisor" className="border-t border-gray-100">
                  <button type="button" aria-expanded={isOpen(g.id)} onClick={() => toggle(g.id)}
                    className="flex w-full items-center gap-2 px-4 py-3 text-left hover:bg-amber-50/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-600">
                    {isOpen(g.id) ? <ChevronDown size={16} className="shrink-0 text-stone-400" /> : <ChevronRight size={16} className="shrink-0 text-stone-400" />}
                    <span className="min-w-0 flex-1 break-words text-sm font-medium text-stone-800">
                      {g.name}
                      {g.code && <span className="ml-2 text-xs font-normal text-stone-500">{g.code}</span>}
                      {!g.active && <span className="ml-2 text-xs font-normal text-stone-400">(removed)</span>}
                    </span>
                    <span data-testid="esi-count" className="text-sm font-semibold text-stone-800">
                      {g.rows.length}{g.rows.length !== g.total && <span className="font-normal text-stone-500"> of {g.total}</span>}
                    </span>
                  </button>
                  {isOpen(g.id) && <ul className="bg-stone-50/50">{g.rows.map(labourRow)}</ul>}
                </section>
              ))}
            </div>
          )}

        {earlier.some(matches) && (
          <section data-testid="esi-earlier" className="mt-6 overflow-hidden rounded-xl border border-amber-200 bg-white">
            <div className="px-4 py-3">
              <h2 className="text-sm font-semibold text-amber-900">Forms sent before labour forms were introduced</h2>
              <p className="mt-1 text-xs text-stone-600">
                It is not known whether these describe a labourer or the person who sent them. They are not counted above and not
                exported until an ESI administrator opens the form and confirms it.
              </p>
            </div>
            <ul>{earlier.filter(matches).map(labourRow)}</ul>
          </section>
        )}
      </main>

      <Dialog open={!!viewing} onOpenChange={(o) => { if (!o) close() }}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          {viewing && (
            <>
              <DialogHeader>
                <DialogTitle className="break-words pr-6">{viewing.labour_name}</DialogTitle>
                <DialogDescription>
                  Supervisor: {[viewing.supervisor_name, viewing.supervisor_code].filter(Boolean).join(' · ')} · Submitted {istDay(viewing.submitted_at)}
                </DialogDescription>
              </DialogHeader>
              {detail.isError ? (
                <p role="alert" className="text-sm text-red-600">Could not load the details: {(detail.error as Error).message}</p>
              ) : !detail.data ? (
                <p className="py-6 text-center text-sm text-stone-400">Loading...</p>
              ) : (
                <>
                  {detail.data.status === 'reopened' && detail.data.reopen_reason && (
                    <p data-testid="esi-reopen-note" className="rounded-md bg-amber-50 p-3 text-sm text-amber-900 break-words">
                      Reopened by {detail.data.reopened_by_name ?? 'unknown'}
                      {detail.data.reopened_at ? ` on ${istDay(detail.data.reopened_at)}` : ''}: {detail.data.reopen_reason}
                    </p>
                  )}
                  {isAdmin && detail.data.before_labour && viewing.supervisor_id !== employee?.id && (
                    <div data-testid="esi-confirm-kind" className="space-y-2 rounded-md border border-amber-200 p-3">
                      <p className="text-sm text-stone-700">
                        This form was sent before labour forms were introduced. Whose details are these?
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {detail.data.kind !== 'labour' && (
                          <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal" disabled={busy} onClick={() => setKind(viewing, 'labour')}>
                            A labourer under {viewing.supervisor_name}
                          </Button>
                        )}
                        {detail.data.kind !== 'self' && (
                          <Button size="sm" variant="outline" className="h-auto min-h-9 whitespace-normal" disabled={busy} onClick={() => setKind(viewing, 'self')}>
                            {viewing.supervisor_name}’s own details
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      {detail.data.status === 'submitted' ? (
                        <>
                          {detail.data.kind === 'labour' && (
                            <Button size="sm" variant="outline" disabled={exporting} onClick={() => exportOne(viewing)}>
                              <Download size={14} className="mr-1.5" /> Export to Excel
                            </Button>
                          )}
                          {noReopen(viewing) ? (
                            <p data-testid="esi-no-reopen" className="basis-full text-xs text-stone-500">{noReopen(viewing)}</p>
                          ) : (
                            <Button size="sm" variant="outline" disabled={busy || reason !== null} onClick={() => setReason('')}>
                              <RotateCcw size={14} className="mr-1.5" /> Reopen for correction
                            </Button>
                          )}
                        </>
                      ) : (
                        <p className="text-sm text-amber-800">Waiting for the supervisor to submit the correction. Shown below is what was last submitted.</p>
                      )}
                    </div>
                  )}
                  {canManage && reason !== null && detail.data.status === 'submitted' && (
                    <form className="space-y-2 rounded-md border border-amber-200 p-3"
                      onSubmit={(e) => { e.preventDefault(); reopen(viewing) }}>
                      <label htmlFor="esi-reason" className="block text-sm font-medium text-stone-700">
                        Why is this form being reopened? (required)
                      </label>
                      <textarea id="esi-reason" rows={2} maxLength={500} required autoFocus value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        className="w-full rounded-md border border-input bg-white px-3 py-2 text-sm" />
                      <p className="text-xs text-stone-500">
                        {viewing.supervisor_name} will see this reason and can then change and submit this one form again. Their other
                        forms stay locked. It is left out of Excel exports until then. Do not write Aadhaar, PAN or account numbers here.
                      </p>
                      <div className="flex gap-2">
                        <Button type="submit" size="sm" className="bg-amber-800 hover:bg-amber-700" disabled={busy || !reason.trim()}>
                          {busy ? 'Reopening...' : 'Reopen form'}
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setReason(null)}>Cancel</Button>
                      </div>
                    </form>
                  )}
                  {/* Photos are fetched only here, for the one form opened. */}
                  <EsiDetails data={detail.data}
                    renderDocument={(t) => <EsiDocumentView id={detail.data!.documents?.[t]} name={DOCUMENTS[t].name} />} />
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
