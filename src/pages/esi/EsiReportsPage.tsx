import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Download, Eye, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Badge } from '../../components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { EsiDetails } from '../../components/esi/EsiDetails'
import { EsiDocumentView } from '../../components/esi/EsiDocumentView'
import { useAuth } from '../../hooks/useAuth'
import {
  ESI_PRIVATE_QUERY, EsiError, fetchEsiDetail, fetchEsiExport, fetchEsiReports, reopenEsiForm, useEsiAccess,
  type EsiReportRow,
} from '../../lib/esi'
import { downloadEsiWorkbook } from '../../lib/esiExcel'
import { DOCUMENTS, formatDate, todayIst } from '../../lib/esiForm'

const day = (iso: string) => formatDate(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso)))

function StatusBadge({ status }: { status: EsiReportRow['status'] }) {
  return status === 'submitted'
    ? <Badge className="bg-green-100 text-green-800 hover:bg-green-100 border-transparent">Submitted</Badge>
    : <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100 border-transparent">Reopened for correction</Badge>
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
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [status, setStatus] = useState('all')
  const [viewing, setViewing] = useState<EsiReportRow | null>(null)
  const [exporting, setExporting] = useState(false)
  const [reopening, setReopening] = useState(false)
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

  const detail = useQuery({
    queryKey: ['esi-detail', employee?.id, viewing?.employee_id],
    queryFn: () => fetchEsiDetail(viewing!.employee_id),
    enabled: !!viewing,
    ...ESI_PRIVATE_QUERY,
    refetchOnWindowFocus: 'always',
  })

  const q = search.trim().toLowerCase()
  const filtered = rows.filter((r) =>
    (status === 'all' || r.status === status) &&
    (!q || r.employee_name.toLowerCase().includes(q) || (r.employee_code ?? '').toLowerCase().includes(q)))
  const exportable = filtered.filter((r) => r.status === 'submitted')

  // A refusal means access has changed: ask again, and drop what is on screen.
  const recheckIfRefused = (e: unknown) => {
    if (!(e instanceof EsiError) || e.code !== '42501') return
    queryClient.invalidateQueries({ queryKey: ['esi-access'] })
    queryClient.invalidateQueries({ queryKey: ['esi-reports'] })
    close()
  }
  const close = () => { setViewing(null); setReason(null) }
  // The server refuses both; this only avoids offering a button that cannot work.
  const noReopen = !viewing ? null
    : viewing.employee_id === employee?.id ? 'You cannot reopen your own form. Ask an admin or another person with ESI Access.'
    : !viewing.employee_active ? 'This person has been removed, so their form cannot be reopened.'
    : null

  const exportRows = async (ids: string[], filename: string) => {
    setExporting(true)
    try {
      const records = await fetchEsiExport(ids)
      if (!records.length) throw new Error('There is nothing to export.')
      await downloadEsiWorkbook(records, filename)
      toast.success(`Exported ${records.length} employee${records.length === 1 ? '' : 's'}`)
    } catch (e) {
      toast.error(`Export failed: ${(e as Error).message}`)
      recheckIfRefused(e)
    } finally {
      setExporting(false)
    }
  }

  const reopen = async (row: EsiReportRow) => {
    if (!reason?.trim()) return
    setReopening(true)
    try {
      const { form_enabled } = await reopenEsiForm(row.employee_id, reason)
      if (form_enabled) toast.success(`${row.employee_name} can now correct the form`)
      else toast.warning(`Reopened, but ESI Form is switched off for ${row.employee_name}. Ask an admin to switch it on in Employee Management.`)
      close()
    } catch (e) {
      toast.error((e as Error).message)
      recheckIfRefused(e)
    } finally {
      setReopening(false)
      queryClient.invalidateQueries({ queryKey: ['esi-reports'] })
    }
  }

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
          <Input placeholder="Search name or code" aria-label="Search name or code" value={search}
            onChange={(e) => setSearch(e.target.value)} className="bg-white w-full sm:w-56" />
          <label className="text-xs text-stone-500">
            Submitted from
            <Input type="date" value={from} max={to || todayIst()} onChange={(e) => setFrom(e.target.value)} className="bg-white w-40 mt-1" />
          </label>
          <label className="text-xs text-stone-500">
            Submitted to
            <Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="bg-white w-40 mt-1" />
          </label>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-52 bg-white" aria-label="Filter by status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="submitted">Submitted</SelectItem>
              <SelectItem value="reopened">Reopened for correction</SelectItem>
            </SelectContent>
          </Select>
          <div className="flex-1" />
          <span className="text-sm text-stone-500">{filtered.length} form{filtered.length === 1 ? '' : 's'}</span>
          {canManage && (
            <Button size="sm" className="bg-amber-800 hover:bg-amber-700" disabled={exporting || !exportable.length}
              onClick={() => exportRows(exportable.map((r) => r.employee_id), `ESI_details_${todayIst()}.xlsx`)}>
              <Download size={14} className="mr-1.5" /> {exporting ? 'Exporting...' : `Export to Excel (${exportable.length})`}
            </Button>
          )}
        </div>

        <div className="bg-white rounded-xl border border-gray-100 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-gray-50">
                <TableHead className="text-xs font-medium">Employee</TableHead>
                <TableHead className="text-xs font-medium">Employee Code</TableHead>
                <TableHead className="text-xs font-medium">Submission Date</TableHead>
                <TableHead className="text-xs font-medium">Status</TableHead>
                <TableHead className="text-xs font-medium text-right">Details</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!rangeOk ? (
                <TableRow><TableCell colSpan={5} className="text-center py-8 text-stone-400 text-sm">Choose a valid date range</TableCell></TableRow>
              ) : reports.isLoading ? (
                <TableRow><TableCell colSpan={5} className="text-center py-8 text-stone-400 text-sm">Loading ESI forms...</TableCell></TableRow>
              ) : reports.isError ? (
                <TableRow><TableCell colSpan={5} className="text-center py-8 text-sm text-red-600">
                  Could not load ESI forms: {(reports.error as Error).message}{' '}
                  <button className="underline" onClick={() => reports.refetch()}>Retry</button>
                </TableCell></TableRow>
              ) : filtered.length === 0 ? (
                <TableRow><TableCell colSpan={5} className="text-center py-8 text-stone-400 text-sm">No ESI forms for this selection</TableCell></TableRow>
              ) : filtered.map((r) => (
                <TableRow key={r.employee_id}>
                  <TableCell className="font-medium text-sm text-stone-800">
                    {r.employee_name}
                    {!r.employee_active && <span className="ml-2 text-xs font-normal text-stone-400">(removed)</span>}
                  </TableCell>
                  <TableCell className="text-sm">{r.employee_code ?? '—'}</TableCell>
                  <TableCell className="text-sm whitespace-nowrap">{day(r.submitted_at)}</TableCell>
                  <TableCell><StatusBadge status={r.status} /></TableCell>
                  <TableCell className="text-right">
                    <Button variant="outline" size="sm" className="h-7 text-xs whitespace-nowrap" onClick={() => setViewing(r)}>
                      <Eye size={12} className="mr-1" /> View Details
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </main>

      <Dialog open={!!viewing} onOpenChange={(o) => { if (!o) close() }}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          {viewing && (
            <>
              <DialogHeader>
                <DialogTitle>{viewing.employee_name}{viewing.employee_code ? ` · ${viewing.employee_code}` : ''}</DialogTitle>
                <DialogDescription>Submitted {day(viewing.submitted_at)}</DialogDescription>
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
                      {detail.data.reopened_at ? ` on ${day(detail.data.reopened_at)}` : ''}: {detail.data.reopen_reason}
                    </p>
                  )}
                  {canManage && (
                    <div className="flex flex-wrap gap-2">
                      {detail.data.status === 'submitted' ? (
                        <>
                          <Button size="sm" variant="outline" disabled={exporting}
                            onClick={() => exportRows([viewing.employee_id], `ESI_${viewing.employee_code || 'employee'}_${todayIst()}.xlsx`)}>
                            <Download size={14} className="mr-1.5" /> Export to Excel
                          </Button>
                          {noReopen ? (
                            <p data-testid="esi-no-reopen" className="basis-full text-xs text-stone-500">{noReopen}</p>
                          ) : (
                            <Button size="sm" variant="outline" disabled={reopening || reason !== null} onClick={() => setReason('')}>
                              <RotateCcw size={14} className="mr-1.5" /> Reopen for correction
                            </Button>
                          )}
                        </>
                      ) : (
                        <p className="text-sm text-amber-800">Waiting for the employee to submit the correction. Shown below is what was last submitted.</p>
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
                        {viewing.employee_name} can then change and submit the form again. It is left out of Excel exports until they do.
                        Do not write Aadhaar, PAN or account numbers here.
                      </p>
                      <div className="flex gap-2">
                        <Button type="submit" size="sm" className="bg-amber-800 hover:bg-amber-700" disabled={reopening || !reason.trim()}>
                          {reopening ? 'Reopening...' : 'Reopen form'}
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setReason(null)}>Cancel</Button>
                      </div>
                    </form>
                  )}
                  {/* Photos are fetched only here, for the one person opened. */}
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
