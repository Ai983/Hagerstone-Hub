// Daily Progress Report (DPR) — data access for the Hub.
//
// The Hub client is bound to the `public` schema, so everything here goes
// through the public.dpr_* functions in supabase/sql/dpr_hub.sql. Those
// functions decide who may see or change what; nothing in this file (or in the
// pages that use it) is a security boundary.
import { useQuery } from '@tanstack/react-query'
import { supabase } from './supabase'

export type DprType = 'site' | 'office'

export const DPR_TYPE_LABELS: Record<DprType, string> = {
  site: 'Site DPR',
  office: 'Office DPR',
}

export interface DprAccess {
  is_admin: boolean
  is_incharge: boolean
  site_ids: string[]
}

/** One row of the DPR Management table. */
export interface DprSettingRow {
  employee_id: string
  name: string
  employee_code: string | null
  designation: string | null
  department: string | null
  dpr_enabled: boolean
  dpr_type: DprType
  is_incharge: boolean
  site_ids: string[]
}

export interface DprSite {
  id: string
  name: string
}

export interface DprReportRow {
  report_id: string | null
  employee_id: string
  employee_name: string
  employee_code: string | null
  report_date: string // YYYY-MM-DD, Asia/Kolkata
  dpr_type: DprType
  site_id: string | null
  site_name: string | null
  status: 'submitted' | 'pending'
  submitted_at: string | null
  on_roll_manpower: number | null
  off_roll_manpower: number | null
  todays_target: string | null
  todays_achievement: string | null
  downfall: string | null
  procurement: string | null
  office_work: string | null
}

export async function fetchDprAccess(): Promise<DprAccess> {
  const { data, error } = await supabase.rpc('dpr_my_access')
  if (error) throw new Error(error.message)
  return data as DprAccess
}

/**
 * Whether the signed-in person is a project in-charge. Admins are known from
 * useAuth already; this is only needed to decide if a non-admin gets the DPR
 * button and the reports page. A failed lookup means "not shown" — the
 * functions behind the pages still refuse on their own.
 */
export function useDprAccess(enabled = true) {
  return useQuery({
    queryKey: ['dpr-access'],
    queryFn: fetchDprAccess,
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  })
}

export async function fetchDprSettings(): Promise<DprSettingRow[]> {
  const { data, error } = await supabase.rpc('dpr_admin_list')
  if (error) throw new Error(error.message)
  return (data ?? []) as DprSettingRow[]
}

/** Active attendance sites — the same list the attendance portal offers. */
export async function fetchDprSites(): Promise<DprSite[]> {
  const { data, error } = await supabase.rpc('attendance_sites')
  if (error) throw new Error(error.message)
  return (data ?? []) as DprSite[]
}

export type DprSettingChange = Pick<
  DprSettingRow, 'employee_id' | 'dpr_enabled' | 'dpr_type' | 'is_incharge' | 'site_ids'
>

/** Saves every changed row in one transaction: all of them, or none. */
export async function saveDprSettings(rows: DprSettingChange[]): Promise<number> {
  const { data, error } = await supabase.rpc('dpr_admin_save', { p_rows: rows })
  if (error) throw new Error(error.message)
  return (data as { saved: number }).saved
}

export async function fetchDprReports(from: string, to: string): Promise<DprReportRow[]> {
  const { data, error } = await supabase.rpc('dpr_report_list', { p_from: from, p_to: to })
  if (error) throw new Error(error.message)
  return (data ?? []) as DprReportRow[]
}

/** Today's date in Asia/Kolkata as YYYY-MM-DD (report dates are IST days). */
export function istToday(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * "2026-12-26" -> "26 Dec 2026".
 * report_date is a Postgres `date`: a calendar day in Asia/Kolkata with no
 * time and no zone, which the API sends as YYYY-MM-DD. It is formatted from
 * its own digits and never passed through `new Date()` — building a Date
 * from it invites a time-zone shift, and gluing a time onto anything that is
 * not exactly YYYY-MM-DD yields "Invalid Date". Only the leading YYYY-MM-DD is
 * read, so a value that arrives with a time attached still shows its day.
 */
export function formatReportDate(value: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? ''))
  if (!m) return '—'
  const month = MONTHS[Number(m[2]) - 1]
  return month ? `${m[3]} ${month} ${m[1]}` : '—'
}

export function sameSites(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const s = new Set(a)
  return b.every((x) => s.has(x))
}

export function isSettingChanged(a: DprSettingChange, b: DprSettingChange): boolean {
  return (
    a.dpr_enabled !== b.dpr_enabled ||
    a.dpr_type !== b.dpr_type ||
    a.is_incharge !== b.is_incharge ||
    !sameSites(a.site_ids, b.site_ids)
  )
}
