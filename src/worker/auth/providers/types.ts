import type { Bindings } from '../../env'

/**
 * How Catalyst signs a person in. Catalyst keeps its own accounts, sessions,
 * products and keys; a provider only answers "who is this?" with a verified email.
 *
 * Add one: write a file in this folder that exports a `LoginProvider`, add it to
 * `allProviders` in `index.ts`, and name its `id` in the var `LOGIN_PROVIDERS`.
 * docs/ACCOUNTS.md, "Login providers".
 */
export type LoginProvider = {
  /** Lower case, in URLs and in `LOGIN_PROVIDERS`. Stored on `identities.provider`: never rename one in use. */
  readonly id: string
  /** The button text, e.g. "Continue with Google". */
  readonly label: string
  /**
   * `redirect`: the button sends the browser to `startUrl`, and the provider sends it back to
   * `/login/return/<id>` with its answer in the query or the fragment.
   * `email`: the Log in screen asks for an email and sends `{ email }` (local development).
   */
  readonly kind: 'redirect' | 'email'
  /**
   * Whether this provider can sign people in on this request's host, and for `redirect`
   * where the button goes. `null` hides it from the Log in screen.
   */
  start(context: LoginContext): LoginStart | null
  /**
   * Checks what came back (`redirect`: every query and fragment parameter of the return URL;
   * `email`: `{ email }`) and answers the person. Throws `LoginFailed` for anything else.
   */
  finish(
    context: LoginContext,
    params: Record<string, string>,
  ): Promise<LoginIdentity>
}

export type LoginContext = {
  env: Bindings
  /** The URL of the request to Catalyst. */
  url: URL
  /** Work that may finish after the answer, such as revoking a provider's session. */
  waitUntil: (promise: Promise<unknown>) => void
}

export type LoginStart = { startUrl: string | null }

export type LoginIdentity = {
  /** The person's stable id at this provider. */
  subject: string
  /** Verified by the provider. Lower case. */
  email: string
}

/** A refused login. The route answers `status` with `{ error: { code, message } }`. */
export class LoginFailed extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 502,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'LoginFailed'
  }
}

/** The page a `redirect` provider sends the browser back to. */
export function returnUrl(origin: string, id: string): string {
  return new URL(`/login/return/${id}`, origin).toString()
}
