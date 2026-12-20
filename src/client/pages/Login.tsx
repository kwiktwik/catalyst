import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import { setSession } from '../auth'
import { formValue } from '../ui'
import { AuthForm } from './AuthForm'

export function LoginPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const login = useMutation({
    mutationFn: (json: { email: string; password: string }) =>
      unwrap(api.auth.login.$post({ json })),
    onSuccess: ({ account }) => {
      setSession(queryClient, account)
      navigate('/products', { replace: true })
    },
  })
  return (
    <AuthForm
      title="Log in"
      submitLabel="Log in"
      passwordAutoComplete="current-password"
      pending={login.isPending}
      error={login.error}
      onSubmit={(event) => {
        event.preventDefault()
        login.mutate({
          email: formValue(event.currentTarget, 'email'),
          password: formValue(event.currentTarget, 'password'),
        })
      }}
      footer={
        <>
          No account yet?{' '}
          <Link to="/signup" className="underline">
            Sign up
          </Link>
        </>
      }
    />
  )
}
