import { Navigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { canViewUserAccess } from '../config/userAccess'

/** Employee Management: admins manage people; the founder may open it to view access. */
export function EmployeesRoute({ children }: { children: React.ReactNode }) {
  const { employee, loading, status, isAdmin } = useAuth()

  if (loading) return null
  if (status === 'anon') return <Navigate to="/login" replace />
  if (!isAdmin && !canViewUserAccess(employee)) return <Navigate to="/dashboard" replace />

  return <>{children}</>
}
