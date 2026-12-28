import { addressSpelling } from './addresses'
import type { ChannelAdapter } from './channels'
import type { Bindings } from './env'
import { currentId, idsOfPerson } from './merges'

/**
 * The cap of a product (docs/RULES.md, "Message cap"): at most `messages` for
 * one person in `days` days on a medium. No row in `message_caps`: no cap. A
 * person is the address a message goes to, so two user ids with one phone share
 * a cap; it is the user id where the kind has no address. `dispatch` notes on
 * each delivery what it counts for (`counted_on`, `counted_at`, `counted_to`),
 * so a cap that is set today knows the days before.
 */

const dayMs = 24 * 60 * 60 * 1000

/** The address a message counts for: in the one spelling an unsubscribe of it uses. */
export function countedTo(
  adapter: ChannelAdapter,
  to: string | null,
): string | null {
  return to === null ? null : (addressSpelling(adapter, to) ?? to)
}

/**
 * How many messages count against the cap `c` for one person: those that went
 * out, or may have. One that failed, was skipped or waits for another try does not.
 * A row with no address counts for its user, also one from before the address was
 * noted. So does one made for an id that was merged into theirs, whatever address
 * it went to: it was this person who got it.
 */
export const countedBy = (of: {
  userId: string
  /** `countedTo` of the message. */
  address: string
  now: string
  /** Not this delivery. */
  except?: string
}) => {
  const count = (whose: string) => `(SELECT count(*) FROM deliveries d
  WHERE d.product_id = c.product_id AND ${whose}
    AND d.counted_on = c.medium AND d.counted_at > ${of.now} - c.days * ${dayMs}
    AND (d.status IN ('sending', 'sent') OR d.reason = 'outcome_unknown')
    ${of.except ? `AND d.id <> ${of.except}` : ''})`
  const ofMerged = `(d.merged = 1 OR d.user_id <> ${currentId('c.product_id', of.userId)})`
  return `(${count(`d.counted_to = ${of.address}`)}
    + ${count(`d.user_id IN ${idsOfPerson('c.product_id', of.userId)}
      AND (d.counted_to IS NULL OR (d.counted_to IS NOT ${of.address} AND ${ofMerged}))`)})`
}

export type CapStanding = {
  messages: number
  days: number
  /** What counts for this person now. */
  sent: number
}

/** The cap on a medium and where one person stands, or `null` when there is no cap. */
export function readCap(
  env: Bindings,
  productId: string,
  adapter: ChannelAdapter,
  /** `to`: the address a message would go to, `null` without one. */
  who: { userId: string; to: string | null },
  now: number,
): Promise<CapStanding | null> {
  return env.DB.prepare(
    `SELECT c.messages, c.days, ${countedBy({ userId: '?3', now: '?4', address: '?5' })} AS sent
     FROM message_caps c WHERE c.product_id = ?1 AND c.medium = ?2`,
  )
    .bind(
      productId,
      adapter.medium,
      who.userId,
      now,
      countedTo(adapter, who.to),
    )
    .first<CapStanding>()
}
