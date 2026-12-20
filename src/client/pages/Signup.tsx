import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { ApiError, api, unwrap } from '../api'
import { setSession } from '../auth'
import { formValue } from '../ui'
import { AuthForm } from './AuthForm'

export function SignupPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const open = useQuery({
    queryKey: ['signup-open'],
    queryFn: () => unwrap(api.auth.signup.$get()),
  })
  const signup = useMutation({
    mutationFn: (json: { email: string; password: string }) =>
      unwrap(api.auth.signup.$post({ json })),
    onSuccess: ({ account }) => {
      setSession(queryClient, account)
      navigate('/products', { replace: true })
    },
  })

  const closed =
    open.data?.open === false ||
    (signup.error instanceof ApiError && signup.error.code === 'signup_closed')
  if (closed) {
    return (
      <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center px-6">
        <p className="text-xs tracking-[0.22em] text-[#6d6458] uppercase">
          Catalyst
        </p>
        <h1 className="mt-3 font-serif text-4xl font-normal">Sign up</h1>
        <p className="mt-3 text-[#3f3830]">
          Sign-up is closed. Ask the owner of this Catalyst for an account.
        </p>
        <p className="mt-8 text-sm text-[#3f3830]">
          Have an account?{' '}
          <Link to="/login" className="underline">
            Log in
          </Link>
        </p>
      </main>
    )
  }

  return (
    <AuthForm
      title="Sign up"
      intro="Send events from your app and message your users on WhatsApp or email when they match a rule."
      submitLabel="Create account"
      passwordAutoComplete="new-password"
      pending={signup.isPending}
      error={signup.error}
      onSubmit={(event) => {
        event.preventDefault()
        signup.mutate({
          email: formValue(event.currentTarget, 'email'),
          password: formValue(event.currentTarget, 'password'),
        })
      }}
      footer={
        <>
          Have an account?{' '}
          <Link to="/login" className="underline">
            Log in
          </Link>
        </>
      }
    />
  )
}
