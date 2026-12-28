import { sha256Hex } from '../crypto'

/**
 * The people a flow holds out (docs/FLOWS.md, "Holdout"), to see what the flow
 * itself brings: they would enter, and get nothing instead.
 */

/** What a flow is measured by: the event, and the days a person has for it. */
export type Goal = { event: string; days: number }

/**
 * Whether the flow holds this person out. Each person has one place from 0 to
 * 100 in a flow, from its id and theirs, and those below the percent are out.
 * So it is always the same answer, a higher percent keeps everyone who was out,
 * and the places in two flows have nothing to do with each other.
 */
export async function isHeldOut(
  flowId: string,
  userId: string,
  percent: number | null | undefined,
): Promise<boolean> {
  if (!percent) return false
  const hash = await sha256Hex(`holdout:${flowId}:${userId}`)
  const place = (Number.parseInt(hash.slice(0, 8), 16) / 2 ** 32) * 100
  return place < percent
}
