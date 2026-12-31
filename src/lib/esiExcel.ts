// ESI Excel export: one workbook, ONE worksheet, one row per labourer. The
// supervisor's name is repeated on every row; nothing else of theirs but their
// employee code is included.
// Family members are repeating column groups on that row, as many as the
// largest family in the export needs.
import type { CellValue, Column } from 'exceljs'
import type { EsiRecord } from './esi'
import { GENDERS, MARITAL_STATUSES, RELATIONSHIPS, type DocType } from './esiForm'

type Kind = 'text' | 'code' | 'date' | 'long' | 'link'

interface Col {
  header: string
  kind: Kind
  width: number
  value: (r: EsiRecord) => string | null | undefined
}

const label = (map: Record<string, readonly [string, string]>, key: string) => map[key]?.[0] ?? key
const istDate = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso))

const col = (header: string, value: Col['value'], kind: Kind = 'text', width = 18): Col => ({ header, value, kind, width })

const fullName = (p?: { first_name: string; middle_name: string | null; last_name: string | null }) =>
  p && [p.first_name, p.middle_name, p.last_name].filter(Boolean).join(' ')

// A link to the Hub's own document page, never to storage: it carries no token,
// and opening it needs a signed-in person who is still allowed.
const documentColumn = (origin: string, header: string, type: DocType): Col =>
  col(header, (r) => {
    const id = r.documents?.[type]
    return id ? `${origin}/esi/documents/${encodeURIComponent(id)}` : null
  }, 'link', 18)

const labourColumns = (origin: string): Col[] => [
  col('Supervisor Name', (r) => r.supervisor_name, 'text', 26),
  col('Labour Full Name', fullName, 'text', 32),
  col('Supervisor Employee Code', (r) => r.supervisor_code, 'code', 16),
  col('Date of Joining', (r) => r.date_of_joining, 'date', 16),
  col('Date of Birth', (r) => r.date_of_birth, 'date', 14),
  col('Mobile Number', (r) => r.mobile, 'code', 16),
  col('Gender', (r) => label(GENDERS, r.gender), 'text', 10),
  col('Marital Status', (r) => label(MARITAL_STATUSES, r.marital_status), 'text', 15),
  col('Aadhaar Number', (r) => r.aadhaar, 'code', 18),
  col('PAN Number', (r) => r.pan, 'code', 14),
  col('UAN Number', (r) => r.uan, 'code', 18),
  documentColumn(origin, 'UAN Screenshot', 'uan_screenshot'),
  col('Permanent Address', (r) => r.permanent_address, 'long', 40),
  col('Current Address', (r) => r.current_address, 'long', 40),
  col('Bank Account Number', (r) => r.bank_account, 'code', 24),
  col('IFSC Code', (r) => r.ifsc, 'code', 15),
  col('Submission Date', (r) => istDate(r.submitted_at), 'date', 16),
]

const familyColumns = (i: number): Col[] => {
  const n = `Family Member ${i + 1}`
  return [
    col(`${n} - Full Name`, (r) => fullName(r.family[i]), 'text', 32),
    col(`${n} - Date of Birth`, (r) => r.family[i]?.date_of_birth, 'date', 34),
    col(`${n} - Relationship`, (r) => r.family[i] && label(RELATIONSHIPS, r.family[i].relationship), 'text', 33),
  ]
}

const documentColumns = (origin: string): Col[] => [
  documentColumn(origin, 'Aadhaar Front', 'aadhaar_front'),
  documentColumn(origin, 'Aadhaar Back', 'aadhaar_back'),
  documentColumn(origin, 'PAN Card Front', 'pan_front'),
  documentColumn(origin, 'Bank Passbook', 'bank_passbook'),
]

// Text is always written as a string cell, never as a formula, so a name such
// as "=1+1" stays exactly that. A date cell is built from its own digits in
// UTC, which is how Excel stores it, so no time zone can move it by a day.
function cellValue(c: Col, r: EsiRecord): CellValue {
  const v = c.value(r)
  if (c.kind === 'link') return v ? { text: 'View Document', hyperlink: v } : 'Not uploaded'
  if (v === null || v === undefined || v === '') return null
  if (c.kind === 'date') {
    const [y, m, d] = v.split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d))
  }
  return String(v)
}

export async function buildEsiWorkbook(records: EsiRecord[], origin: string): Promise<ArrayBuffer> {
  // Loaded on demand: only someone exporting pays for the library.
  const { default: ExcelJS } = await import('exceljs')
  const maxFamily = records.reduce((n, r) => Math.max(n, r.family.length), 0)
  const columns = [
    ...labourColumns(origin),
    ...Array.from({ length: maxFamily }, (_, i) => familyColumns(i)).flat(),
    ...documentColumns(origin),
  ]

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('ESI Details', { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] })
  ws.columns = columns.map((c): Partial<Column> => ({
    header: c.header,
    width: c.width,
    style: {
      alignment: { vertical: 'top', wrapText: c.kind === 'long' },
      ...(c.kind === 'code' ? { numFmt: '@' } : c.kind === 'date' ? { numFmt: 'dd-mm-yyyy' } : {}),
    },
  }))
  records.forEach((r) => {
    const row = ws.addRow(columns.map((c) => cellValue(c, r)))
    row.eachCell((cell) => { if (cell.hyperlink) cell.font = { color: { argb: 'FF0563C1' }, underline: true } })
  })

  const header = ws.getRow(1)
  header.font = { bold: true }
  header.alignment = { vertical: 'middle', wrapText: true }
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: records.length + 1, column: columns.length } }

  return (await wb.xlsx.writeBuffer()) as ArrayBuffer
}

export async function downloadEsiWorkbook(records: EsiRecord[], filename: string): Promise<void> {
  const buffer = await buildEsiWorkbook(records, window.location.origin)
  const url = URL.createObjectURL(new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
