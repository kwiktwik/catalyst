import { Navigate, useLocation } from 'react-router'

/** An address that moved: goes to the new one and keeps the query. */
export function Moved({ to }: { to: string }) {
  const { search, hash } = useLocation()
  return <Navigate to={{ pathname: to, search, hash }} replace />
}
