import { z } from 'zod'
import type { Bindings } from '../env'
import { type Fix, placePath } from '../explain'
import { limits } from '../limits'
import { previewOn } from '../preview'
import { type Ask, askApproval } from '../services/approvals'
import { type Actor, revisionField } from '../services/changes'
import { invalidBefore, notFound } from '../services/refusal'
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
export const flowIds = 'Call list_flows for the ids of this product’s flows.'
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

export const before = z
  .string()
  .optional()
  .describe(
    'The "next_before" of the page before this one. Leave it out for the first page.',
  )

/** A page of a list that is read whole. The cursor is the key of the last row given. */
export function pageOf<T>(
  rows: T[],
  keyOf: (row: T) => string,
  cursor: string | undefined,
): { rows: T[]; next_before: string | null } {
  let start = 0
  if (cursor !== undefined) {
    start = rows.findIndex((row) => keyOf(row) === cursor) + 1
    if (start === 0) throw invalidBefore()
  }
  const page = rows.slice(start, start + limits.mcpRowsPerPage)
  const last = page.at(-1)
  const more = start + page.length < rows.length
  return { rows: page, next_before: more && last ? keyOf(last) : null }
}

/** One value of a list row: a long one is left out, so a page fits in an agent's context. */
export function brief(
  value: Record<string, unknown> | null,
  fullWith: string,
): unknown {
  if (value === null) return null
  const { length } = JSON.stringify(value)
  return length <= limits.mcpListValueChars
    ? value
    : `Left out: ${length} characters. Call ${fullWith} for all of it.`
}

export const revision = revisionField
  .unwrap()
  .describe(
    'The "revision" you read. Refused when someone changed it since: read it again first.',
  )

export function actorOf(context: ToolContext): Actor {
  return { type: 'agent', id: context.agentKeyId }
}

export function approvalUrl(context: ToolContext, approvalId: string): string {
  return screen(context, `approvals/${encodeURIComponent(approvalId)}`)
}

/** Stores the action and answers with the page where a person approves it. */
export async function ask(context: ToolContext, wanted: Ask) {
  const approval = await askApproval(
    context.env,
    context.productId,
    context.agentKeyId,
    wanted,
  )
  return {
    people: wanted.userId ? [wanted.userId] : [],
    result: {
      status: 'needs_approval',
      approval_id: approval.id,
      approval_url: approvalUrl(context, approval.id),
      asks_to: approval.ask,
      expires_at: approval.expires_at,
      next_step:
        'Nothing has happened yet. Stop, and show the person approval_url: only they can approve it, in their browser. When they say they did, call get_approval with this approval_id. Do not do the action again.',
    },
  }
}

/** `made`: what the call creates. */
export function requestIdOf(made: string, example: string) {
  const error = `Send a request_id of your own, at most ${limits.requestId.max} characters.`
  return z
    .string({ error })
    .min(limits.requestId.min, { error })
    .max(limits.requestId.max, { error })
    .describe(
      `Your own id for this ${made}, like "${example}". Sent again after an error, it returns the ${made} made first and never makes a second one.`,
    )
}
