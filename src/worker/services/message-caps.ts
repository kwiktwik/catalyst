import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { listMediums, messagesName } from '../channels'
import { getDb } from '../db/client'
import { messageCaps } from '../db/schema'
import type { Bindings } from '../env'
import { limits } from '../limits'
import { type Actor, recordChange } from './changes'
import { checkMedium } from './people'

/** The caps of a product on the Settings screen. What one does to a message: `message-cap.ts`. */

const whole = (what: string, { min, max }: { min: number; max: number }) => {
  const error = `Enter the ${what} as a whole number from ${min} to ${max}.`
  return z
    .number({ error })
    .int({ error })
    .min(min, { error })
    .max(max, { error })
}

export const messageCapBody = z.object({
  messages: whole('messages', limits.messageCap.messages),
  days: whole('days', limits.messageCap.days),
})

/** Every medium, with its cap or `null`. */
export async function listMessageCaps(env: Bindings, productId: string) {
  const rows = await getDb(env)
    .select()
    .from(messageCaps)
    .where(eq(messageCaps.productId, productId))
  return listMediums().map((medium) => {
    const row = rows.find((one) => one.medium === medium)
    return {
      medium,
      /** "emails", "WhatsApp messages" */
      messages_name: messagesName(medium),
      cap: row ? { messages: row.messages, days: row.days } : null,
    }
  })
}

const changed = (
  env: Bindings,
  productId: string,
  actor: Actor,
  medium: string,
  now: number,
) =>
  recordChange(env, {
    productId,
    actor,
    action: 'edited',
    target: 'product',
    targetId: productId,
    details: { fields: ['message_cap'], medium },
    now,
  })

export async function setMessageCap(
  env: Bindings,
  productId: string,
  actor: Actor,
  medium: string,
  { messages, days }: z.output<typeof messageCapBody>,
) {
  checkMedium(medium)
  const now = Date.now()
  const values = { messages, days, updatedAt: now }
  await getDb(env).batch([
    getDb(env)
      .insert(messageCaps)
      .values({ productId, medium, ...values })
      .onConflictDoUpdate({
        target: [messageCaps.productId, messageCaps.medium],
        set: values,
      }),
    changed(env, productId, actor, medium, now),
  ])
  return listMessageCaps(env, productId)
}

export async function removeMessageCap(
  env: Bindings,
  productId: string,
  actor: Actor,
  medium: string,
) {
  checkMedium(medium)
  await getDb(env).batch([
    getDb(env)
      .delete(messageCaps)
      .where(
        and(
          eq(messageCaps.productId, productId),
          eq(messageCaps.medium, medium),
        ),
      ),
    changed(env, productId, actor, medium, Date.now()),
  ])
  return listMessageCaps(env, productId)
}
