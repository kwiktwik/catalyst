import { eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { messagesName } from '../channels'
import { getDb } from '../db/client'
import { products, type Reach } from '../db/schema'
import type { AppEnv } from '../http'
import { liveVersionOf } from '../pipeline/converted'
import { previewOn } from '../preview'
import {
  lastUnsubscribed,
  type Recipient,
  suppress,
  unsuppress,
} from '../suppressions'
import { page } from './page'
import { readToken } from './token'

/**
 * `/u/:token`: the public unsubscribe pages (docs/UNSUBSCRIBE.md). No session,
 * no script. The signed token is the only authority, and only a `POST` changes
 * anything, because mail scanners open links.
 */

type Link = {
  recipient: Recipient
  path: string
  productName: string
  messages: string
  /** They may still get other messages after an unsubscribe from marketing. */
  sendsOthers: boolean
}

/** Whether a rule that is on, or a flow as it is published, has a transactional message. */
async function sendsTransactional(
  c: Context<AppEnv>,
  productId: string,
): Promise<boolean> {
  if (!previewOn(c.env, 'transactional')) return false
  const found = await c.env.DB.prepare(
    `SELECT 1 FROM rules WHERE product_id = ?1 AND transactional = 1 AND enabled = 1 AND deleted_at IS NULL
     UNION ALL
     SELECT 1 FROM flows f JOIN flow_versions v ON v.id = ${liveVersionOf}
       WHERE f.product_id = ?1 AND f.deleted_at IS NULL AND f.status <> 'off'
         AND v.definition LIKE '%"transactional":true%'
     LIMIT 1`,
  )
    .bind(productId)
    .first()
  return found !== null
}

async function readLink(c: Context<AppEnv>): Promise<Link | null> {
  const token = c.req.param('token') ?? ''
  const recipient = await readToken(c.env, token)
  if (!recipient) return null
  const [product] = await getDb(c.env)
    .select({ name: products.name })
    .from(products)
    .where(eq(products.id, recipient.productId))
    .limit(1)
  if (!product) return null
  return {
    recipient,
    path: `/u/${token}`,
    productName: product.name,
    messages: messagesName(recipient.medium),
    sendsOthers: await sendsTransactional(c, recipient.productId),
  }
}

function badLink(c: Context<AppEnv>) {
  return page(c, 404, {
    title: 'This link does not work',
    text: 'It may have been cut off. Open it again from the message, or copy the whole link.',
  })
}

const others = (link: Link) =>
  `${link.productName} may still write to you about something you did there, like an order.`

function unsubscribedPage(c: Context<AppEnv>, link: Link, reach: Reach) {
  const marketing = link.sendsOthers && reach === 'marketing'
  return page(c, 200, {
    title: `You will not get ${marketing ? 'marketing ' : ''}${link.messages} from ${link.productName} again`,
    text: `${marketing ? `${others(link)} ` : ''}Did you change your mind?`,
    button: { label: 'Subscribe again', action: `${link.path}/resubscribe` },
  })
}

export const unsubscribeRoutes = new Hono<AppEnv>()
  .get('/:token', async (c) => {
    const link = await readLink(c)
    if (!link) return badLink(c)
    const now = await lastUnsubscribed(c.env, link.recipient)
    if (now) return unsubscribedPage(c, link, now.reach)
    const messages = `${link.sendsOthers ? 'marketing ' : ''}${link.messages}`
    return page(c, 200, {
      title: `Stop ${messages} from ${link.productName}?`,
      text: `Press the button and ${link.productName} will not send you ${messages} any more.${link.sendsOthers ? ` ${others(link)}` : ''}`,
      button: { label: 'Unsubscribe', action: link.path },
    })
  })
  // The page's button, and a mail app's own Unsubscribe button (RFC 8058, body
  // `List-Unsubscribe=One-Click`). Both mean the same, so the body is not read.
  .post('/:token', async (c) => {
    const link = await readLink(c)
    if (!link) return badLink(c)
    await getDb(c.env).batch(
      await suppress(c.env, link.recipient, 'link', 'marketing', Date.now()),
    )
    const now = await lastUnsubscribed(c.env, link.recipient)
    return unsubscribedPage(c, link, now?.reach ?? 'marketing')
  })
  // Reached by opening the address of the page below again.
  .get('/:token/resubscribe', (c) => c.redirect(`/u/${c.req.param('token')}`))
  .post('/:token/resubscribe', async (c) => {
    const link = await readLink(c)
    if (!link) return badLink(c)
    await getDb(c.env).batch(
      await unsuppress(c.env, link.recipient, 'link', Date.now()),
    )
    return page(c, 200, {
      title: `You will get ${link.messages} from ${link.productName} again`,
      text: 'You can close this page.',
    })
  })
