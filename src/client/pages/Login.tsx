import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { api, unwrap } from '../api'
import { setSession } from '../auth'
import { Button, ErrorLine, errorFor, Field, formValue } from '../ui'

const providersKey = ['login-providers'] as const

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[1.15fr_1fr]">
      <div className="hidden flex-col justify-between bg-[#1c1915] p-12 text-[#f3efe6] lg:flex">
        <div aria-hidden="true" className="h-4" />
        <div className="max-w-lg space-y-5">
          <h2 className="font-serif text-4xl font-normal leading-tight">
            Turn server events into timely messages.
          </h2>
          <p className="text-sm leading-relaxed text-[#cfc6b8]">
            Send plain HTTP events from your app, connect your own delivery
            channels, write rules with optional waits and conditions, and
            inspect every delivery in one place.
          </p>
        </div>
        <p className="text-xs text-[#8f8577]">
          Open source · Runs on your own Cloudflare account
        </p>
      </div>
      <main className="flex flex-col justify-center px-6 py-12 sm:px-12 lg:px-16">
        <div className="mx-auto w-full max-w-sm">
          <p className="text-xs font-medium tracking-[0.22em] text-[#6d6458] uppercase lg:fixed lg:top-12 lg:left-12 lg:text-[#b9afa0]">
            Catalyst
          </p>
          <h1 className="mt-3 font-serif text-4xl font-normal lg:mt-0">
            Log in
          </h1>
          {children}
        </div>
      </main>
    </div>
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
      setSession(queryClient, account)
      navigate('/products', { replace: true })
    },
  })
}

function EmailLogin({ id, label }: { id: string; label: string }) {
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
        <Button type="submit" disabled={login.isPending}>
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
      <p className="mt-3 text-[#3f3830]">
        Send events from your app and message your users on WhatsApp or email
        when they match a rule.
      </p>
      <div className="mt-8 space-y-6">
        {providers.data?.providers.map((provider) =>
          provider.kind === 'email' ? (
            <EmailLogin
              key={provider.id}
              id={provider.id}
              label={provider.label}
            />
          ) : provider.startUrl ? (
            <a
              key={provider.id}
              href={provider.startUrl}
              className="block rounded-md bg-[#1c1915] px-4 py-2 text-center text-sm font-medium text-[#f3efe6]"
            >
              {provider.label}
            </a>
          ) : null,
        )}
        {providers.data?.providers.length === 0 ? (
          <p className="text-[#3f3830]">
            No way to log in is set up for this address.
          </p>
        ) : null}
        <ErrorLine
          message={
            error ??
            (providers.isError ? errorFor(providers.error, null) : undefined)
          }
        />
        {providers.data && !providers.data.signupOpen ? (
          <p className="text-sm text-[#3f3830]">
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
      <p className="mt-3 text-[#3f3830]">Logging you in…</p>
    </Shell>
  )
}
