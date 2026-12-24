import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link, Navigate, Outlet } from 'react-router'
import { ApiError, api, unwrap } from './api'
import { Button, ErrorState, useConfirm } from './ui'
import { hasUnsavedChanges, leaveQuestion } from './unsaved'

export type Account = { id: string; email: string }

export const meKey = ['me'] as const

/** The logged-in account, or `null` when the session is missing or over. */
export function useMe() {
  return useQuery({
    queryKey: meKey,
    queryFn: async (): Promise<Account | null> => {
      try {
        return (await unwrap(api.auth.me.$get())).account
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) return null
        throw error
      }
    },
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
}

/**
 * Drops every cached answer of the previous session and sets the account.
 * The `me` query stays in the cache so the screens watching it switch at once.
 */
export function setSession(
  queryClient: QueryClient,
  account: Account | null,
): void {
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] !== meKey[0],
  })
  queryClient.setQueryData(meKey, account)
}

/** Any `401` from `/api` means the session is over: show Log in. */
export function onApiError(queryClient: QueryClient, error: unknown): void {
  if (error instanceof ApiError && error.status === 401) {
    if (queryClient.getQueryData(meKey) === null) return
    setSession(queryClient, null)
  }
}

function Header({ account }: { account: Account }) {
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const logout = useMutation({
    mutationFn: () => unwrap(api.auth.logout.$post()),
    // `RequireAuth` then shows Log in.
    onSettled: () => setSession(queryClient, null),
  })
  return (
    <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-line bg-card px-4 sm:px-6">
      <Link
        to="/products"
        className="rounded-sm text-base font-semibold hover:text-accent"
      >
        Catalyst
      </Link>
      <div className="flex min-w-0 items-center gap-4">
        <span className="hidden truncate text-muted sm:inline">
          {account.email}
        </span>
        <Button
          variant="quiet"
          disabled={logout.isPending}
          onClick={async () => {
            if (hasUnsavedChanges() && !(await confirm(leaveQuestion))) return
            logout.mutate()
          }}
        >
          Log out
        </Button>
      </div>
    </header>
  )
}

/** The logged-in part of the app. Without a session it shows Log in. */
export function RequireAuth() {
  const me = useMe()
  if (me.isPending) return <Page />
  if (me.isError) {
    return (
      <Page>
        <main className="p-4 sm:p-6">
          <ErrorState message={me.error.message} onRetry={() => me.refetch()} />
        </main>
      </Page>
    )
  }
  if (me.data === null) return <Navigate to="/login" replace />
  return (
    <Page>
      <Header account={me.data} />
      <Outlet />
    </Page>
  )
}

/** Log in and Sign up redirect to Products when a session exists. */
export function GuestOnly() {
  const me = useMe()
  if (me.isPending) return <Page />
  if (me.data) return <Navigate to="/products" replace />
  return (
    <Page>
      <Outlet />
    </Page>
  )
}

function Page({ children }: { children?: React.ReactNode }) {
  return <div className="min-h-dvh">{children}</div>
}
