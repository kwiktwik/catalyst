import type { Bindings } from '../../env'
import { devProvider } from './dev'
import { kwiktwikProvider } from './kwiktwik'
import type { LoginProvider } from './types'

export type { LoginContext, LoginIdentity, LoginProvider } from './types'
export { LoginFailed } from './types'

/** Every provider this build knows. `LOGIN_PROVIDERS` picks which of them run. */
export const allProviders: readonly LoginProvider[] = [
  kwiktwikProvider,
  devProvider,
]

/** The providers named in `LOGIN_PROVIDERS` (comma separated), in that order. Unknown names are skipped. */
export function enabledProviders(env: Bindings): LoginProvider[] {
  const names = (env.LOGIN_PROVIDERS ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean)
  const enabled: LoginProvider[] = []
  for (const name of names) {
    const provider = allProviders.find((p) => p.id === name)
    if (provider && !enabled.includes(provider)) enabled.push(provider)
  }
  return enabled
}
