// ESI — data access for the Hub.
//
// Everything goes through the public.esi_* functions in
// supabase/sql/20261231120000_esi_labour.sql. Those functions decide who may
// see or change what; nothing in this file (or in the pages that use it) is a
// security boundary.
//
// ESI data is sensitive: queries that hold form or report contents use
// ESI_PRIVATE_QUERY so nothing stays cached once the page is left, and nothing
// is ever written to localStorage.
import { useQuery } from '@tanstack/react-query'
import { supabase } from './supabase'
import { useAuth } from '../hooks/useAuth'
import { formatDate, type DocIds, type EsiFormData, type FamilyMember } from './esiForm'

export const ESI_PRIVATE_QUERY = { gcTime: 0, staleTime: 0, retry: 1 } as const

export interface EsiAccess {
  is_admin: boolean
  can_fill: boolean
  can_view: boolean
}

/**
 * `labour`      a labourer's form.
 * `unconfirmed` sent before labour forms existed; an ESI admin still has to say whose it is.
 * `self`        such a form, confirmed to be about the person who sent it.
 */
export type EsiFormKind = 'labour' | 'self' | 'unconfirmed'
export type EsiStatus = 'submitted' | 'reopened'

/** One labourer's form. The supervisor is the Hub employee who sent it. */
export interface EsiRecord extends Omit<EsiFormData, 'middle_name' | 'last_name' | 'pan' | 'uan' | 'bank_account' | 'ifsc' | 'family'> {
  submission_id: string
  kind: EsiFormKind
  /** Sent before labour forms existed: only then may an ESI admin set `kind`. */
  before_labour: boolean
  supervisor_id: string
  supervisor_name: string
  supervisor_code: string | null
  supervisor_active: boolean
  middle_name: string | null
  last_name: string | null
  pan: string | null
  /** Empty on forms sent before the UAN was asked for. */
  uan: string | null
  bank_account: string | null
  ifsc: string | null
  status: EsiStatus
  revision: number
  submitted_at: string
  last_request_id: string
  /** Submitted supporting documents. Missing for forms sent before they were required. */
  documents?: DocIds
  reopened_at?: string | null
  reopen_reason?: string | null
  /** Sent with report details only. */
  reopened_by_name?: string | null
  family: (Omit<FamilyMember, 'middle_name' | 'last_name'> & { middle_name: string | null; last_name: string | null })[]
}

export interface EsiMyLabour {
  forms: {
    submission_id: string
    labour_name: string
    status: EsiStatus
    kind: EsiFormKind
    submitted_at: string
    reopen_reason: string | null
  }[]
  /** Photos uploaded for a form that has not been sent. */
  unfinished: { form_id: string; photos: number; started_at: string }[]
}

export interface EsiReportRow {
  submission_id: string
  labour_name: string
  kind: EsiFormKind
  supervisor_id: string
  supervisor_name: string
  supervisor_code: string | null
  supervisor_active: boolean
  submitted_at: string
  status: EsiStatus
  revision: number
  /** Times another supervisor tried to enter the same Aadhaar number. */
  duplicate_attempts: number
}

export interface EsiPermission {
  employee_id: string
  can_fill: boolean
  can_view: boolean
}

/** Carries the Postgres code so callers can tell a refusal from a lost connection. */
export class EsiError extends Error {
  code: string
  field: string
  constructor(error: { message: string; code?: string; details?: string | null }) {
    super(error.message)
    this.code = error.code ?? ''
    this.field = error.details ?? ''
  }
}

async function call<T>(fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args)
  if (error) throw new EsiError(error)
  return data as T
}

export const fetchEsiAccess = () => call<EsiAccess>('esi_my_access')
export const fetchMyLabour = () => call<EsiMyLabour>('esi_my_labour')
/** One of the caller's own forms; `submission` is null for one not sent yet. */
export const fetchMyEsiForm = (formId: string) => call<{ submission: EsiRecord | null }>('esi_my_form', { p_form_id: formId })
/** `removeUanScreenshot` takes the submitted screenshot off a reopened form. */
export async function submitEsiForm(formId: string, requestId: string, data: EsiFormData, removeUanScreenshot = false): Promise<void> {
  const r = await call<{ saved: boolean; field?: string; message?: string }>('esi_submit',
    { p_form_id: formId, p_request_id: requestId, p_data: removeUanScreenshot ? { ...data, remove_uan_screenshot: true } : data })
  // A refusal the server also had to log comes back as an answer, not an error.
  if (!r.saved) throw new EsiError({ message: r.message ?? '', code: 'P0001', details: r.field })
}
export const fetchEsiReports = (from: string, to: string) =>
  call<EsiReportRow[] | null>('esi_labour_list', { p_from: from || null, p_to: to || null }).then((r) => r ?? [])
export const fetchEsiDetail = (submissionId: string) => call<EsiRecord | null>('esi_report_detail', { p_submission_id: submissionId })
export const fetchEsiExport = (submissionIds: string[]) => call<EsiRecord[]>('esi_export', { p_submission_ids: submissionIds })
export const reopenEsiForm = (submissionId: string, reason: string) =>
  call<{ form_enabled: boolean }>('esi_reopen', { p_submission_id: submissionId, p_reason: reason })
export const setEsiFormKind = (submissionId: string, kind: 'labour' | 'self') =>
  call<null>('esi_set_form_kind', { p_submission_id: submissionId, p_kind: kind })
export const fetchEsiPermissions = () => call<EsiPermission[] | null>('esi_admin_permissions').then((r) => r ?? [])
export const setEsiPermission = (employeeId: string, permission: 'form' | 'access', enabled: boolean) =>
  call<EsiPermission>('esi_admin_set_permission', { p_employee_id: employeeId, p_permission: permission, p_enabled: enabled })

/** A server timestamp as its Asia/Kolkata day, DD-MM-YYYY. */
export const istDay = (iso: string) =>
  formatDate(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso)))

/**
 * The signed-in person's ESI permissions. Keyed by employee so one person's
 * answer is never reused for the next, and re-checked every minute and on
 * returning to the tab so a revoked permission closes the page.
 */
export function useEsiAccess() {
  const { employee } = useAuth()
  return useQuery({
    queryKey: ['esi-access', employee?.id],
    queryFn: fetchEsiAccess,
    enabled: !!employee,
    staleTime: 0,
    refetchInterval: 60_000,
    refetchOnWindowFocus: 'always',
    retry: 1,
  })
}
