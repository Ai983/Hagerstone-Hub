import { Navigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { canViewUserAccess } from '../config/userAccess'

/** Only the logins in config/userAccess.ts. The database function checks again. */
export function UserAccessRoute({ children }: { children: React.ReactNode }) {
  const { employee, loading, status } = useAuth()

  if (loading) return null
  if (status === 'anon') return <Navigate to="/login" replace />
  if (!canViewUserAccess(employee)) return <Navigate to="/dashboard" replace />

  return <>{children}</>
}
