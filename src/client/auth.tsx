import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link, Navigate, Outlet, useLocation } from 'react-router'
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

const returnKey = 'catalyst.return-to'

/** The Worker's own page where an agent signs in (docs/MCP.md): the browser has to load it. */
const signInPage = /^\/oauth\/authorize\?/

export function isSignInPage(path: string): boolean {
  return signInPage.test(path)
}

/** That page sends a person without a session to `/login?next=…`. Any other address is ignored. */
export function rememberSignIn(next: string | null): void {
  if (!next || !isSignInPage(next)) return
  try {
    sessionStorage.setItem(returnKey, next)
  } catch {
    // Then Log in ends on Products, and the person starts again from the agent.
  }
}

/** The screen a link opened before there was a session, or Products. */
export function returnPath(): string {
  try {
    const stored = sessionStorage.getItem(returnKey)
    if (stored && (stored.startsWith('/products/') || isSignInPage(stored))) {
      return stored
    }
  } catch {
    // No storage in this browser.
  }
  return '/products'
}

/** Set once a session was seen here: after Log out nobody is brought back. */
let hadSession = false

/** Remembers the link a person opened, like an approval, for after Log in. */
function ToLogin() {
  const { pathname, search } = useLocation()
  const [opened] = useState(`${pathname}${search}`)
  useEffect(() => {
    if (hadSession) return
    try {
      sessionStorage.setItem(returnKey, opened)
    } catch {
      // Then Log in ends on Products.
    }
  }, [opened])
  return <Navigate to="/login" replace />
}

/** The logged-in part of the app. Without a session it shows Log in. */
export function RequireAuth() {
  const me = useMe()
  const loggedIn = Boolean(me.data)
  useEffect(() => {
    if (!loggedIn) return
    hadSession = true
    try {
      sessionStorage.removeItem(returnKey)
    } catch {
      // Nothing was stored.
    }
  }, [loggedIn])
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
  if (me.data === null) return <ToLogin />
  return (
    <Page>
      <Header account={me.data} />
      <Outlet />
    </Page>
  )
}

/** Leaves the app for the page where the person's agent waits. */
function ToSignInPage({ path }: { path: string }) {
  useEffect(() => {
    try {
      sessionStorage.removeItem(returnKey)
    } catch {
      // Nothing was stored.
    }
    window.location.replace(path)
  }, [path])
  return <Page />
}

/** Log in and Sign up lead on when a session exists. */
export function GuestOnly() {
  const me = useMe()
  const [next] = useState(() =>
    new URLSearchParams(window.location.search).get('next'),
  )
  // Before the first answer: a person who is logged in is led on at once.
  useEffect(() => rememberSignIn(next), [next])
  // Read once: leaving for it clears it.
  const [to, setTo] = useState<string | null>(null)
  const loggedIn = Boolean(me.data)
  useEffect(() => {
    if (loggedIn) setTo(returnPath())
  }, [loggedIn])
  if (me.isPending) return <Page />
  if (me.data) {
    if (to === null) return <Page />
    return isSignInPage(to) ? (
      <ToSignInPage path={to} />
    ) : (
      <Navigate to={to} replace />
    )
  }
  return (
    <Page>
      <Outlet />
    </Page>
  )
}

function Page({ children }: { children?: React.ReactNode }) {
  return <div className="min-h-dvh">{children}</div>
}
