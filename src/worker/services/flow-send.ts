import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getChannel } from '../channels'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import type { Bindings } from '../env'
import { reasons } from '../explain'
import { tryFlow } from '../flows/try'
import { findMessage } from '../flows/walk'
import { limits } from '../limits'
import { renderMessage } from '../pipeline/message'
import { parseObject } from '../rule-check'
import { unsubscribeUrlFor } from '../unsubscribe/token'
import { revisionField } from './changes'
import { checkTestSend, testChannel, testUserId } from './channel-writes'
import {
  changedFlow,
  checkWhole,
  draftOf,
  requireFlow,
  triggerEvent,
  unfinished,
} from './flows'
import { invalid, Refusal } from './refusal'

/** "Send to me" on a flow's Test (docs/FLOWS.md). */

export const flowSendBody = z.object({
  event_id: z.string({ error: 'Choose an event.' }).max(limits.eventId.max),
  /** What `to` is: the `recipientTrait` of the channels to send through. */
  trait: z.string({ error: 'Say which kind of address this is.' }),
  to: z
    .string({ error: 'Enter an address.' })
    .trim()
    .min(1, { error: 'Enter an address.' })
    .max(limits.channelFieldChars, { error: 'This address is too long.' }),
  /** The draft that was tested. Without it the stored one is sent. */
  revision: revisionField,
})

type Sent = {
  step_id: string
  sent: boolean
  /** Why not. */
  reason: string | null
}

/**
 * The messages on the way of one stored event through the draft, filled in with
 * that event and its person, all to one typed address. Waits are skipped.
 *
 * Sensitive values are dots in them. Only channels that send to such an address
 * take part: another one would reach the customer's own server as if this were
 * real. Each message is a test send of its channel, so it is no delivery, is
 * not retried, and is refused when the address belongs to someone who
 * unsubscribed.
 */
export async function sendFlowMessages(
  env: Bindings,
  productId: string,
  flowId: string,
  { event_id, trait, to, revision }: z.output<typeof flowSendBody>,
): Promise<{ messages: Sent[] }> {
  const row = await requireFlow(env, productId, flowId)
  if (revision !== undefined && revision !== row.draftRevision) {
    throw await changedFlow(env, row)
  }
  const { problems, flow, channels } = await checkWhole(
    env,
    productId,
    draftOf(row),
  )
  if (!flow || problems.length > 0) throw unfinished(problems, 'send it')
  const event = await triggerEvent(env, productId, flow, event_id)
  const { path, traits, sensitive } = await tryFlow(
    env,
    productId,
    flowId,
    flow,
    channels,
    event,
    Date.now(),
  )
  const [product] = await getDb(env)
    .select({ name: products.name })
    .from(products)
    .where(eq(products.id, productId))

  const messages = []
  for (const { step_id } of path) {
    const step = findMessage(flow.steps, step_id)
    const channel = step ? channels.get(step.channel_id) : undefined
    const adapter = channel ? getChannel(channel.kind) : undefined
    if (!step || !channel || adapter?.recipientTrait !== trait) continue
    const rendered = renderMessage(adapter.messageFields, step.message, {
      event: { name: event.name, properties: parseObject(event.properties) },
      user: { id: event.userId, traits },
      product: { name: product?.name ?? '' },
      // Never the link of the event's person: whoever gets this may click it.
      // None in a transactional message, as in `dispatch`.
      unsubscribe_url: step.transactional
        ? null
        : await unsubscribeUrlFor(env, {
            productId,
            medium: adapter.medium,
            userId: testUserId,
          }),
      // As in Test: nobody gets to see a sensitive value by sending it to themselves.
      shown: sensitive.shown,
    })
    messages.push({
      step_id,
      channelId: channel.id,
      rendered,
      transactional: step.transactional === true,
    })
  }
  if (messages.length === 0) {
    throw invalid('to', `No message on this path goes to a ${trait}.`)
  }

  // Everything that can be refused is refused before the first one goes out.
  for (const { channelId, rendered, transactional } of messages) {
    if (!rendered.ok) continue
    const { message } = rendered
    await checkTestSend(
      env,
      productId,
      channelId,
      { to, message },
      transactional,
    )
  }
  const done: Sent[] = []
  for (const { step_id, channelId, rendered, transactional } of messages) {
    const reason = rendered.ok
      ? await send(
          env,
          productId,
          channelId,
          { to, message: rendered.message },
          transactional,
        )
      : reasons.missing_variable.sentence(rendered.missing)
    done.push({ step_id, sent: reason === null, reason })
  }
  return { messages: done }
}

/** One test send, which reads the unsubscribes again. `null` when it went out, else why not. */
async function send(
  env: Bindings,
  productId: string,
  channelId: string,
  body: Parameters<typeof testChannel>[3],
  transactional: boolean,
): Promise<string | null> {
  try {
    const { result } = await testChannel(
      env,
      productId,
      channelId,
      body,
      undefined,
      transactional,
    )
    if (result.ok) return null
    return result.detail ? `${result.reason} (${result.detail})` : result.reason
  } catch (error) {
    // The ones before it are out, so this is its answer and not the whole request's.
    if (error instanceof Refusal) return error.message
    throw error
  }
}
