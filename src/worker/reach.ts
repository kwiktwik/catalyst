import { addressKind, addressOf, addressSpelling } from './addresses'
import { isBounced } from './bounces'
import type { Bindings } from './env'
import type { ReachState } from './flows/walk'
import { stopsMessage, unsubscribedReach } from './suppressions'

/**
 * "Can this person be reached on a medium" (docs/FLOWS.md, "Asking about a
 * message"): they have an address there, and nothing stops that kind of message
 * to it. The message cap is not part of it: it is about when, not whether.
 */
export async function reachOn(
  env: Bindings,
  { productId, userId }: { productId: string; userId: string },
  traits: Record<string, unknown>,
  medium: string,
): Promise<{ marketing: ReachState; transactional: ReachState }> {
  const adapter = addressKind(medium)
  const to = adapter?.recipientTrait
    ? addressOf(traits, adapter.recipientTrait)
    : null
  if (!adapter || to === null || addressSpelling(adapter, to) === null) {
    return { marketing: 'no_address', transactional: 'no_address' }
  }
  if (await isBounced(env, productId, adapter, to)) {
    return { marketing: 'bounced', transactional: 'bounced' }
  }
  const reach = await unsubscribedReach(
    env,
    { productId, medium, userId },
    adapter,
    to,
  )
  const stateFor = (transactional: boolean): ReachState =>
    stopsMessage(env, reach, transactional) ? 'unsubscribed' : 'reachable'
  return { marketing: stateFor(false), transactional: stateFor(true) }
}
