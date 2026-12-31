import { Navigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { useEsiAccess } from '../lib/esi'

/**
 * `form`    — the signed-in supervisor's labourers and their forms: "ESI Form" permission.
 * `reports` — ESI Reports: ESI admins, or "ESI Access" permission.
 * This only decides what the browser shows. The public.esi_* functions make
 * the same checks again on the server for every request.
 */
export function EsiRoute({ mode, children }: { mode: 'form' | 'reports'; children: React.ReactNode }) {
  const { employee, loading, status } = useAuth()
  const access = useEsiAccess()

  if (loading) return null
  if (status === 'anon') return <Navigate to="/login" replace />
  if (!employee) return <Navigate to="/dashboard" replace />
  // Keep the page (and what has been typed) if a later re-check merely fails;
  // only a real "no" from the server closes it.
  if (!access.data) {
    if (access.isError) {
      return (
        <div role="alert" className="min-h-screen bg-amber-50 p-8 text-center text-sm text-stone-600">
          Could not check your ESI access / ESI अनुमति जाँची नहीं जा सकी.{' '}
          <button className="underline" onClick={() => access.refetch()}>Retry / फिर कोशिश करें</button>
        </div>
      )
    }
    return null
  }
  const allowed = mode === 'form' ? access.data.can_fill : access.data.is_admin || access.data.can_view
  if (!allowed) return <Navigate to="/dashboard" replace />
  return <>{children}</>
}
