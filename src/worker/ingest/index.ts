import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { createMiddleware } from 'hono/factory'
import { z } from 'zod'
import { addressKind, addressSpelling } from '../addresses'
import { requireFullKey, requireWriteKey } from '../auth/write-keys'
import { listMediums } from '../channels'
import { getDb } from '../db/client'
import { reaches } from '../db/schema'
import { type AppEnv, apiError } from '../http'
import { limits } from '../limits'
import { type EventMessage, eventTimes } from '../pipeline/event-message'
import { upsertProfile } from '../pipeline/profiles'
import {
  suppress,
  suppressAddresses,
  unsuppress,
  unsuppressAddresses,
} from '../suppressions'
import { deleteUser } from '../user-data'

/** A JSON object: not an array, not `null`. */
function jsonObject(field: string) {
  return z.custom<Record<string, unknown>>(
    (value) =>
      typeof value === 'object' && value !== null && !Array.isArray(value),
    { error: `"${field}" must be a JSON object.` },
  )
}

function text(field: string, bounds: { min: number; max: number }) {
  const sentence = `"${field}" must be a string of ${bounds.min} to ${bounds.max} characters.`
  return z
    .string({ error: sentence })
    .min(bounds.min, { error: sentence })
    .max(bounds.max, { error: sentence })
}

const trackBody = z.object(
  {
    event: text('event', limits.eventName),
    user_id: text('user_id', limits.userId),
    event_id: text('event_id', limits.eventId).optional(),
    occurred_at: z.iso
      .datetime({
        offset: true,
        error:
          '"occurred_at" must be an ISO 8601 time, like 2026-12-19T08:30:00.000Z.',
      })
      .optional(),
    properties: jsonObject('properties').optional(),
    traits: jsonObject('traits').optional(),
  },
  { error: 'Send the body as one JSON object.' },
)

const identifyBody = z.object(
  {
    user_id: text('user_id', limits.userId),
    traits: jsonObject('traits'),
  },
  { error: 'Send the body as one JSON object.' },
)

/** What an unsubscribe stops. Left out it is `marketing`; a resubscribe undoes all and does not read it. */
const reachField = z
  .enum(reaches, {
    error: `"reach" must be one of: ${reaches.map((one) => `"${one}"`).join(', ')}.`,
  })
  .optional()
  .default('marketing')

const addressesSentence = `"addresses" must be a list of 1 to ${limits.addressBatch.items} strings.`

/** Whom an unsubscribe is about: one user, or a list of addresses in the one spelling of their medium. */
const subscriptionBody = z
  .object(
    {
      user_id: text('user_id', limits.userId).optional(),
      addresses: z
        .array(z.string({ error: addressesSentence }), {
          error: addressesSentence,
        })
        .min(1, { error: addressesSentence })
        .max(limits.addressBatch.items, { error: addressesSentence })
        .optional(),
      medium: z.unknown().transform((value, context) => {
        const mediums = listMediums()
        if (typeof value === 'string' && mediums.includes(value)) return value
        context.addIssue({
          code: 'custom',
          message: `"medium" must be one of: ${mediums.join(', ')}.`,
        })
        return z.NEVER
      }),
      reach: reachField,
    },
    { error: 'Send the body as one JSON object.' },
  )
  .transform(({ user_id, addresses: raw, medium, reach }, context) => {
    const refuse = (message: string) => {
      context.addIssue({ code: 'custom', message })
      return z.NEVER
    }
    if (user_id !== undefined && raw === undefined)
      return { user_id, medium, reach }
    if (user_id !== undefined || raw === undefined) {
      return refuse('Send either "user_id" or "addresses".')
    }
    const adapter = addressKind(medium)
    if (!adapter) return refuse(`Nobody has an address on "${medium}".`)
    const addresses = new Set<string>()
    const invalid: string[] = []
    for (const one of raw) {
      const address = addressSpelling(adapter, one)
      if (address === null) invalid.push(one)
      else addresses.add(address)
    }
    if (addresses.size === 0) {
      return refuse(`None of "addresses" is a valid ${adapter.recipientTrait}.`)
    }
    return { addresses: [...addresses], invalid, medium, reach }
  })

/**
 * Parses the body as JSON whatever its Content-Type, so a bare `curl -d` works.
 * A problem answers `400 invalid_body` with a sentence that names the field.
 */
function body<T extends z.ZodType>(schema: T) {
  return createMiddleware<AppEnv & { Variables: { body: z.output<T> } }>(
    async (c, next) => {
      let value: unknown
      try {
        value = JSON.parse(await c.req.text())
      } catch {
        return apiError(
          c,
          400,
          'invalid_body',
          'Send the body as one JSON object.',
        )
      }
      const parsed = schema.safeParse(value)
      if (!parsed.success) {
        return apiError(
          c,
          400,
          'invalid_body',
          parsed.error.issues[0]?.message ?? 'The request body is not valid.',
        )
      }
      c.set('body', parsed.data)
      return next()
    },
  )
}

/** `INGEST_LIMITER`, keyed by the write key's id: 1000 calls a minute. */
const ingestLimit = createMiddleware<AppEnv>(async (c, next) => {
  const { success } = await c.env.INGEST_LIMITER.limit({
    key: c.var.writeKeyId,
  })
  if (!success) {
    return apiError(
      c,
      429,
      'rate_limited',
      'This write key sent too many calls in the last minute. Wait a moment and send again.',
    )
  }
  return next()
})

const upTo = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: (c) =>
      apiError(
        c,
        413,
        'body_too_large',
        `Send a body of at most ${maxSize / 1024} KB.`,
      ),
  })

const sizeLimit = upTo(limits.requestBodyBytes)
const batchSizeLimit = upTo(limits.addressBatch.bodyBytes)

/** `/v1`: the customer's server, authenticated by a write key. */
export const ingestRoutes = new Hono<AppEnv>()
  .use(requireWriteKey)
  .use(ingestLimit)
  /** Lets a customer check a key. */
  .get('/ping', (c) =>
    c.json({ ok: true as const, product_id: c.var.productId }),
  )
  /** Accepts one event and puts it on `catalyst-events`; the consumer stores it. */
  .post('/track', sizeLimit, body(trackBody), async (c) => {
    const input = c.var.body
    const times = eventTimes(
      input.occurred_at == null ? null : Date.parse(input.occurred_at),
      Date.now(),
    )
    const message: EventMessage = {
      type: 'event',
      product_id: c.var.productId,
      event_id: input.event_id ?? crypto.randomUUID(),
      name: input.event,
      user_id: input.user_id,
      occurred_at: times.occurredAt,
      received_at: times.receivedAt,
      properties: input.properties ?? {},
      traits: input.traits ?? null,
    }
    try {
      await c.env.EVENTS.send(message, { contentType: 'json' })
    } catch (error) {
      console.log(
        JSON.stringify({
          event: 'track_queue_refused',
          product_id: message.product_id,
          message: error instanceof Error ? error.message : 'unknown',
        }),
      )
      return apiError(
        c,
        503,
        'queue_unavailable',
        'Catalyst could not take the event just now. Send it again with the same event_id.',
      )
    }
    return c.json({ ok: true as const, event_id: message.event_id }, 202)
  })
  /** Writes the profile in the request, not through the queue, so a `track` sent after it finds the address. */
  .post('/identify', sizeLimit, body(identifyBody), async (c) => {
    const input = c.var.body
    await upsertProfile(
      c.env,
      c.var.productId,
      input.user_id,
      input.traits,
      Date.now(),
    ).run()
    return c.json({ ok: true as const, user_id: input.user_id })
  })
  /** Removes the user's profile, events and deliveries. Unsubscribes are kept. Safe to repeat. */
  .delete('/users/:user_id', requireFullKey, async (c) => {
    const userId = c.req.param('user_id')
    const deleted = await deleteUser(c.env, c.var.productId, userId, null)
    return c.json({ ok: true as const, user_id: userId, deleted })
  })
  /** For a customer whose own app has the preference switch. Safe to repeat. */
  .post('/unsubscribe', batchSizeLimit, body(subscriptionBody), async (c) => {
    const { productId, body: input } = c.var
    const { medium, reach } = input
    if (input.addresses) {
      const { addresses, invalid } = input
      await suppressAddresses(
        c.env,
        productId,
        medium,
        addresses,
        reach,
        Date.now(),
      )
      return c.json({
        ok: true as const,
        medium,
        addresses: addresses.length,
        invalid,
      })
    }
    const { user_id } = input
    const recipient = { productId, medium, userId: user_id }
    await getDb(c.env).batch(
      await suppress(c.env, recipient, 'api', reach, Date.now()),
    )
    return c.json({ ok: true as const, user_id, medium })
  })
  .post(
    '/resubscribe',
    requireFullKey,
    batchSizeLimit,
    body(subscriptionBody),
    async (c) => {
      const { productId, body: input } = c.var
      const { medium } = input
      if (input.addresses) {
        const { addresses, invalid } = input
        await unsuppressAddresses(c.env, productId, medium, addresses)
        return c.json({
          ok: true as const,
          medium,
          addresses: addresses.length,
          invalid,
        })
      }
      const { user_id } = input
      const recipient = { productId, medium, userId: user_id }
      await getDb(c.env).batch(
        await unsuppress(c.env, recipient, 'api', Date.now()),
      )
      return c.json({ ok: true as const, user_id, medium })
    },
  )
