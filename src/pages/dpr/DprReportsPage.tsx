import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, Eye } from 'lucide-react'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { Badge } from '../../components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../components/ui/dialog'
import { DPR_TYPE_LABELS, fetchDprReports, formatReportDate as fmtDate, istToday, useDprAccess, type DprReportRow } from '../../lib/dpr'

const fmtTime = (t: string | null) =>
  t ? new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }) : '—'

function Field({ label, value }: { label: string; value: string | number | null }) {
  return (
    <div>
      <div className="text-xs font-medium text-stone-500 mb-0.5">{label}</div>
      <div className="text-sm text-stone-800 whitespace-pre-wrap break-words">
        {value === null || value === '' ? <span className="text-stone-400">—</span> : value}
      </div>
    </div>
  )
}

export function DprReportsPage() {
  const navigate = useNavigate()
  const isAdmin = !!useDprAccess().data?.is_admin // DPR admin, as the server sees it
  const [from, setFrom] = useState(istToday())
  const [to, setTo] = useState(istToday())
  const [employee, setEmployee] = useState('all')
  const [site, setSite] = useState('all')
  const [type, setType] = useState('all')
  const [status, setStatus] = useState('all')
  const [viewing, setViewing] = useState<DprReportRow | null>(null)

  const rangeOk = !!from && !!to && from <= to
  // The server returns only what this person may see (an in-charge: site
  // reports at their assigned sites). The other filters narrow that on screen.
  const reports = useQuery({
    queryKey: ['dpr-reports', from, to],
    queryFn: () => fetchDprReports(from, to),
    enabled: rangeOk,
  })
  const rows = useMemo(() => reports.data ?? [], [reports.data])

  const employeeOptions = useMemo(() => {
    const m = new Map<string, string>()
    rows.forEach((r) => m.set(r.employee_id, r.employee_name))
    return [...m].sort((a, b) => a[1].localeCompare(b[1]))
  }, [rows])
  const siteOptions = useMemo(() => {
    const m = new Map<string, string>()
    rows.forEach((r) => { if (r.site_id) m.set(r.site_id, r.site_name ?? 'Unknown site') })
    return [...m].sort((a, b) => a[1].localeCompare(b[1]))
  }, [rows])

  const filtered = rows.filter((r) =>
    (employee === 'all' || r.employee_id === employee) &&
    (site === 'all' || r.site_id === site) &&
    (type === 'all' || r.dpr_type === type) &&
    (status === 'all' || r.status === status))

  const pendingCount = filtered.filter((r) => r.status === 'pending').length

  return (
    <div className="min-h-screen bg-amber-50">
      <header className="bg-white border-b border-gray-100 px-6 py-4">
        <div className="max-w-6xl mx-auto flex items-center gap-3">
          <Button variant="ghost" size="sm" onClick={() => navigate(isAdmin ? '/admin/employees?tab=dpr' : '/dashboard')}>
            <ArrowLeft size={14} className="mr-1" /> {isAdmin ? 'Employee Management' : 'Dashboard'}
          </Button>
          <span className="text-stone-300">|</span>
          <h1 className="font-semibold text-stone-800">DPR Reports</h1>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8">
        {!isAdmin && (
          <p className="text-sm text-stone-500 mb-4">
            Showing Site DPRs for the sites assigned to you. Read only.
          </p>
        )}
        <div className="flex flex-wrap items-end gap-3 mb-6">
          <label className="text-xs text-stone-500">
            From
            <Input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className="bg-white w-40 mt-1" />
          </label>
          <label className="text-xs text-stone-500">
            To
            <Input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="bg-white w-40 mt-1" />
          </label>
          <Select value={employee} onValueChange={setEmployee}>
            <SelectTrigger className="w-48 bg-white" aria-label="Filter by employee"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All employees</SelectItem>
              {employeeOptions.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={site} onValueChange={setSite}>
            <SelectTrigger className="w-48 bg-white" aria-label="Filter by site"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sites</SelectItem>
              {siteOptions.map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
            </SelectContent>
          </Select>
          {isAdmin && (
            <Select value={type} onValueChange={setType}>
              <SelectTrigger className="w-40 bg-white" aria-label="Filter by DPR type"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All DPR types</SelectItem>
                <SelectItem value="site">Site DPR</SelectItem>
                <SelectItem value="office">Office DPR</SelectItem>
              </SelectContent>
            </Select>
          )}
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="w-40 bg-white" aria-label="Filter by status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="submitted">Submitted</SelectItem>
              <SelectItem value="pending">Pending</SelectItem>
            </SelectContent>
          </Select>
          <div className="flex-1" />
          <div className="text-sm text-stone-500">
            {filtered.length} report{filtered.length === 1 ? '' : 's'}{pendingCount > 0 ? ` · ${pendingCount} pending` : ''}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-gray-100 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-gray-50">
                <TableHead className="text-xs font-medium">Employee</TableHead>
                <TableHead className="text-xs font-medium">Report Date</TableHead>
                <TableHead className="text-xs font-medium">DPR Type</TableHead>
                <TableHead className="text-xs font-medium">Site</TableHead>
                <TableHead className="text-xs font-medium">Status</TableHead>
                <TableHead className="text-xs font-medium">Submitted At</TableHead>
                <TableHead className="text-xs font-medium text-right">Report</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!rangeOk ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-stone-400 text-sm">Choose a valid date range</TableCell></TableRow>
              ) : reports.isLoading ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-stone-400 text-sm">Loading reports...</TableCell></TableRow>
              ) : reports.isError ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-sm text-red-600">
                  Could not load reports: {(reports.error as Error).message}{' '}
                  <button className="underline" onClick={() => reports.refetch()}>Retry</button>
                </TableCell></TableRow>
              ) : filtered.length === 0 ? (
                <TableRow><TableCell colSpan={7} className="text-center py-8 text-stone-400 text-sm">No reports for this selection</TableCell></TableRow>
              ) : filtered.map((r) => (
                <TableRow key={`${r.employee_id}-${r.report_date}`}>
                  <TableCell>
                    <div className="font-medium text-sm text-stone-800">{r.employee_name}</div>
                    {r.employee_code && <div className="text-xs text-stone-400">{r.employee_code}</div>}
                  </TableCell>
                  <TableCell className="text-sm whitespace-nowrap">{fmtDate(r.report_date)}</TableCell>
                  <TableCell className="text-sm">{DPR_TYPE_LABELS[r.dpr_type]}</TableCell>
                  <TableCell className="text-sm">{r.site_name ?? '—'}</TableCell>
                  <TableCell>
                    {r.status === 'submitted'
                      ? <Badge className="bg-green-100 text-green-800 hover:bg-green-100 border-transparent">Submitted</Badge>
                      : <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100 border-transparent">Pending</Badge>}
                  </TableCell>
                  <TableCell className="text-sm whitespace-nowrap">{fmtTime(r.submitted_at)}</TableCell>
                  <TableCell className="text-right">
                    {r.status === 'submitted' ? (
                      <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setViewing(r)}>
                        <Eye size={12} className="mr-1" /> View Report
                      </Button>
                    ) : (
                      <span className="text-xs text-stone-400">Not submitted</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </main>

      <Dialog open={!!viewing} onOpenChange={(o) => { if (!o) setViewing(null) }}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          {viewing && (
            <>
              <DialogHeader>
                <DialogTitle>{DPR_TYPE_LABELS[viewing.dpr_type]} — {viewing.employee_name}</DialogTitle>
                <DialogDescription>
                  {fmtDate(viewing.report_date)} · {viewing.site_name ?? 'No site'} · submitted {fmtTime(viewing.submitted_at)}
                </DialogDescription>
              </DialogHeader>
              {viewing.dpr_type === 'site' ? (
                <div className="space-y-4">
                  <div className="grid grid-cols-2 gap-4">
                    <Field label="On-roll Manpower" value={viewing.on_roll_manpower} />
                    <Field label="Off-roll Manpower" value={viewing.off_roll_manpower} />
                  </div>
                  <Field label="Today's Target" value={viewing.todays_target} />
                  <Field label="Today's Achievement" value={viewing.todays_achievement} />
                  <Field label="Downfall / Shortfall" value={viewing.downfall} />
                  <Field label="Material / Procurement Requirements" value={viewing.procurement} />
                </div>
              ) : (
                <Field label="Work completed today" value={viewing.office_work} />
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
