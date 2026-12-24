import { z } from 'zod'
import type { Bindings } from '../env'
import { type Fix, placePath } from '../explain'
import { limits } from '../limits'
import { previewOn } from '../preview'
import { notFound } from '../services/refusal'
import type { RuleJson } from '../services/rules'
import type { ToolContext } from './tool'

/** What the tools that read and the tools that change things share. */

export const id = (what: string) =>
  z
    .string({ error: `Send ${what}.` })
    .min(1, { error: `Send ${what}.` })
    .max(limits.eventId.max, { error: `Send ${what}.` })

export const userId = z
  .string({ error: 'Send the user id.' })
  .min(limits.userId.min, { error: 'Send the user id.' })
  .max(limits.userId.max, { error: 'Send the user id.' })

/** The address of a screen of this product. */
export function screen(
  { origin, productId }: ToolContext,
  path: string,
): string {
  return `${origin}/products/${encodeURIComponent(productId)}/${path}`
}

/** The link of a fix, `null` when it leads to a flow while those are off. */
function reachable(env: Bindings, { link }: Fix): Fix['link'] {
  const toFlow = link?.place === 'flow' || link?.place === 'new_flow'
  return toFlow && !previewOn(env, 'flows') ? null : link
}

export function fixJson(
  context: ToolContext,
  fix: Fix | null,
  ids: Parameters<typeof placePath>[1],
) {
  if (!fix) return null
  const link = reachable(context.env, fix)
  return {
    text: fix.text,
    label: link?.label ?? null,
    url: link ? screen(context, placePath(link.place, ids)) : null,
  }
}

export const ruleIds = 'Call list_rules for the ids of this product’s rules.'
export const channelIds =
  'Call list_channels for the ids of this product’s channels.'

export function ruleOut(context: ToolContext, { id, ...rule }: RuleJson) {
  return {
    rule_id: id,
    ...rule,
    url: screen(context, `rules/${encodeURIComponent(id)}`),
  }
}

/** Before an empty page is answered for a person: whether there is such a person at all. */
export async function requirePerson(
  { env, productId }: ToolContext,
  userId: string,
): Promise<void> {
  const found = await env.DB.prepare(
    `SELECT 1 FROM profiles WHERE product_id = ?1 AND user_id = ?2
     UNION ALL SELECT 1 FROM events WHERE product_id = ?1 AND user_id = ?2
     UNION ALL SELECT 1 FROM deliveries WHERE product_id = ?1 AND user_id = ?2
     UNION ALL SELECT 1 FROM suppressions WHERE product_id = ?1 AND user_id = ?2
     LIMIT 1`,
  )
    .bind(productId, userId)
    .first()
  if (!found) throw notFound('There is no person with this user id.')
}

export const personHelp =
  'Use the user id this app sends as "user_id". list_events shows the ids of recent events. This key sees one product only.'
