import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { api, unwrap } from '../api'
import { isSignInPage, returnPath, setSession } from '../auth'
import {
  Button,
  type ButtonVariant,
  buttonLook,
  ErrorLine,
  errorFor,
  Field,
  formValue,
} from '../ui'

const providersKey = ['login-providers'] as const

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-md px-4 py-10 sm:py-20">
      <p className="text-base font-semibold">Catalyst</p>
      <div className="mt-4 rounded-lg border border-line bg-card p-6">
        <h1 className="text-title font-semibold">Log in</h1>
        {children}
      </div>
      <p className="mt-4 text-xs text-muted">
        Open source. Runs on your own Cloudflare account.
      </p>
    </main>
  )
}

function useLogin(provider: string) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  return useMutation({
    mutationFn: (params: Record<string, string>) =>
      unwrap(
        api.auth.login[':provider'].$post({
          param: { provider },
          json: { params },
        }),
      ),
    onSuccess: ({ account }) => {
      const to = returnPath()
      setSession(queryClient, account)
      // `GuestOnly` leaves for the page where an agent waits.
      if (!isSignInPage(to)) navigate(to, { replace: true })
    },
  })
}

function EmailLogin({
  id,
  label,
  variant,
}: {
  id: string
  label: string
  variant: ButtonVariant
}) {
  const login = useLogin(id)
  return (
    <form
      noValidate
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault()
        login.mutate({ email: formValue(event.currentTarget, 'email') })
      }}
    >
      <Field
        label="Email"
        name="email"
        type="email"
        autoComplete="email"
        error={errorFor(login.error, 'email')}
      />
      <div>
        <Button type="submit" variant={variant} disabled={login.isPending}>
          {label}
        </Button>
        <ErrorLine message={errorFor(login.error, null)} />
      </div>
    </form>
  )
}

/** Every login provider this host offers (`GET /api/auth/providers`). */
export function LoginPage() {
  const [search] = useSearchParams()
  const providers = useQuery({
    queryKey: providersKey,
    queryFn: () => unwrap(api.auth.providers.$get()),
  })
  const error = search.get('error')
  return (
    <Shell>
      <p className="mt-1 text-muted">
        Send events from your app and message your users when they match a rule.
      </p>
      <div className="mt-6 space-y-6">
        {providers.data?.providers.map((provider, index) => {
          // One filled button on the page: the first way to log in.
          const variant = index === 0 ? 'primary' : 'quiet'
          return provider.kind === 'email' ? (
            <EmailLogin
              key={provider.id}
              id={provider.id}
              label={provider.label}
              variant={variant}
            />
          ) : provider.startUrl ? (
            <a
              key={provider.id}
              href={provider.startUrl}
              className={`${buttonLook(variant)} w-full`}
            >
              {provider.label}
            </a>
          ) : null
        })}
        {providers.data?.providers.length === 0 ? (
          <p>No way to log in is set up for this address.</p>
        ) : null}
        <ErrorLine
          message={
            error ??
            (providers.isError ? errorFor(providers.error, null) : undefined)
          }
        />
        {providers.data && !providers.data.signupOpen ? (
          <p className="text-muted">
            Sign-up is closed. Only people who already have an account can log
            in.
          </p>
        ) : null}
      </div>
    </Shell>
  )
}

/**
 * `/login/return/:provider`: a `redirect` provider sends the browser back here. Every query
 * and fragment parameter goes to `POST /api/auth/login/:provider`, which decides.
 */
export function LoginReturnPage() {
  const { provider = '' } = useParams()
  const navigate = useNavigate()
  const login = useLogin(provider)
  const started = useRef(false)

  useEffect(() => {
    if (started.current) return
    started.current = true
    const params: Record<string, string> = {}
    for (const [key, value] of new URLSearchParams(window.location.search)) {
      params[key] = value
    }
    for (const [key, value] of new URLSearchParams(
      window.location.hash.slice(1),
    )) {
      params[key] = value
    }
    // Codes are single use: keep them out of the address bar and history.
    window.history.replaceState(null, '', window.location.pathname)
    login.mutate(params, {
      onError: (error) => {
        const message = errorFor(error, null) ?? 'Could not log in. Try again.'
        navigate(`/login?error=${encodeURIComponent(message)}`, {
          replace: true,
        })
      },
    })
  }, [login, navigate])

  return (
    <Shell>
      <p className="mt-1 text-muted">Logging you in…</p>
    </Shell>
  )
}
