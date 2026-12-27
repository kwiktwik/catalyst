import type { Bindings } from './env'

/**
 * The cap of a product (docs/RULES.md, "Message cap"): at most `messages` for
 * one person in `days` days on a medium. No row in `message_caps`: no cap. A
 * person is a user id. `dispatch` notes on each delivery what it counts for
 * (`counted_on`, `counted_at`), so a cap that is set today knows the days before.
 */

const dayMs = 24 * 60 * 60 * 1000

/**
 * How many messages count against the cap `c` for one person: those that went
 * out, or may have. One that failed, was skipped or waits for another try does not.
 */
export const countedBy = (of: {
  userId: string
  now: string
  /** Not this delivery. */
  except?: string
}) => `(SELECT count(*) FROM deliveries d
  WHERE d.product_id = c.product_id AND d.user_id = ${of.userId}
    AND d.counted_on = c.medium AND d.counted_at > ${of.now} - c.days * ${dayMs}
    AND (d.status IN ('sending', 'sent') OR d.reason = 'outcome_unknown')
    ${of.except ? `AND d.id <> ${of.except}` : ''})`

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
  medium: string,
  userId: string,
  now: number,
): Promise<CapStanding | null> {
  return env.DB.prepare(
    `SELECT c.messages, c.days, ${countedBy({ userId: '?3', now: '?4' })} AS sent
     FROM message_caps c WHERE c.product_id = ?1 AND c.medium = ?2`,
  )
    .bind(productId, medium, userId, now)
    .first<CapStanding>()
}
