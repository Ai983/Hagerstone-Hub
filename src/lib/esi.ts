// ESI — data access for the Hub.
//
// Everything goes through the public.esi_* functions in
// supabase/sql/20261229130000_esi_module.sql. Those functions decide who may
// see or change what; nothing in this file (or in the pages that use it) is a
// security boundary.
//
// ESI data is sensitive: queries that hold form or report contents use
// ESI_PRIVATE_QUERY so nothing stays cached once the page is left, and nothing
// is ever written to localStorage.
import { useQuery } from '@tanstack/react-query'
import { supabase } from './supabase'
import { useAuth } from '../hooks/useAuth'
import type { DocIds, EsiFormData, FamilyMember } from './esiForm'

export const ESI_PRIVATE_QUERY = { gcTime: 0, staleTime: 0, retry: 1 } as const

export interface EsiAccess {
  is_admin: boolean
  can_fill: boolean
  can_view: boolean
}

export interface EsiRecord extends Omit<EsiFormData, 'middle_name' | 'last_name' | 'pan' | 'bank_account' | 'ifsc' | 'family'> {
  employee_id: string
  employee_name: string
  employee_code: string | null
  employee_active: boolean
  middle_name: string | null
  last_name: string | null
  pan: string | null
  bank_account: string | null
  ifsc: string | null
  status: 'submitted' | 'reopened'
  revision: number
  submitted_at: string
  last_request_id: string
  /** Submitted supporting documents. Missing for forms sent before they were required. */
  documents?: DocIds
  /** Sent with report details only. */
  reopened_at?: string | null
  reopen_reason?: string | null
  reopened_by_name?: string | null
  family: (Omit<FamilyMember, 'middle_name' | 'last_name'> & { middle_name: string | null; last_name: string | null })[]
}

export interface EsiMyForm {
  employee_name: string
  employee_code: string | null
  submission: EsiRecord | null
}

export interface EsiReportRow {
  employee_id: string
  employee_name: string
  employee_code: string | null
  employee_active: boolean
  submitted_at: string
  status: 'submitted' | 'reopened'
  revision: number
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
export const fetchMyEsiForm = () => call<EsiMyForm>('esi_my_form')
export const submitEsiForm = (requestId: string, data: EsiFormData) =>
  call<{ saved: boolean; revision: number }>('esi_submit', { p_request_id: requestId, p_data: data })
export const fetchEsiReports = (from: string, to: string) =>
  call<EsiReportRow[] | null>('esi_report_list', { p_from: from || null, p_to: to || null }).then((r) => r ?? [])
export const fetchEsiDetail = (employeeId: string) => call<EsiRecord | null>('esi_report_detail', { p_employee_id: employeeId })
export const fetchEsiExport = (employeeIds: string[]) => call<EsiRecord[]>('esi_export', { p_employee_ids: employeeIds })
export const reopenEsiForm = (employeeId: string, reason: string) =>
  call<{ form_enabled: boolean }>('esi_reopen', { p_employee_id: employeeId, p_reason: reason })
export const fetchEsiPermissions = () => call<EsiPermission[] | null>('esi_admin_permissions').then((r) => r ?? [])
export const setEsiPermission = (employeeId: string, permission: 'form' | 'access', enabled: boolean) =>
  call<EsiPermission>('esi_admin_set_permission', { p_employee_id: employeeId, p_permission: permission, p_enabled: enabled })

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
