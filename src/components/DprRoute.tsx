import { Navigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { useDprAccess } from '../lib/dpr'

/**
 * `manage`  — DPR settings (the old /dpr address): DPR admins only.
 * `reports` — DPR Reports: DPR admins, or an employee flagged Project
 *             In-charge with at least one assigned site.
 * This only decides what the browser shows. The public.dpr_* functions make
 * the same checks again on the server for every request.
 */
export function DprRoute({ mode, children }: { mode: 'manage' | 'reports'; children: React.ReactNode }) {
  const { employee, loading, status } = useAuth()
  // Who is a DPR admin is decided on the server, not from the Hub role.
  const access = useDprAccess(!!employee)

  if (loading) return null
  if (status === 'anon') return <Navigate to="/login" replace />
  if (!employee) return <Navigate to="/dashboard" replace />
  if (access.isLoading) return null
  if (access.data?.is_admin) return <>{children}</>
  if (mode === 'manage' || !access.data?.is_incharge) return <Navigate to="/dashboard" replace />
  return <>{children}</>
}
