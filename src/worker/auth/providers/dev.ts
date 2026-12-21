import { z } from 'zod'
import { LoginFailed, type LoginProvider } from './types'

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

const email = z.string().trim().toLowerCase().pipe(z.email().max(254))

/**
 * Local development and the e2e tests: type any email and you are that person.
 * It answers only on localhost, 127.0.0.1 and [::1], even when `LOGIN_PROVIDERS` names it,
 * so a deployed Worker can never use it.
 */
export const devProvider: LoginProvider = {
  id: 'dev',
  label: 'Continue',
  kind: 'email',
  start: ({ url }) =>
    localHosts.has(url.hostname) ? { startUrl: null } : null,
  async finish({ url }, params) {
    if (!localHosts.has(url.hostname)) {
      throw new LoginFailed(
        403,
        'provider_unavailable',
        'This way to log in only works on localhost.',
      )
    }
    const parsed = email.safeParse(params.email ?? '')
    if (!parsed.success) {
      throw new LoginFailed(
        400,
        'invalid_email',
        'Enter a valid email address.',
      )
    }
    return { subject: parsed.data, email: parsed.data }
  },
}
