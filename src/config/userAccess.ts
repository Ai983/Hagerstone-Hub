import type { Employee } from '../types'

/**
 * Who may open "All Users & Access" (/admin/access): the AI admin login and the founder.
 * By email, not by role, because several logins hold role 'admin'.
 * This only hides the button and the page. The real check is inside the database function
 * public.user_access_list() (supabase/sql/user_access_list.sql). Keep the two in step.
 */
export const USER_ACCESS_EMAILS = ['admin@hagerstone.com', 'world@hagerstone.com']

export function canViewUserAccess(employee: Employee | null | undefined): boolean {
  if (!employee?.email || !employee.is_active) return false
  return USER_ACCESS_EMAILS.includes(employee.email.trim().toLowerCase())
}
