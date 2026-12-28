import { eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { messagesName } from '../channels'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import type { AppEnv } from '../http'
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
  }
}

function badLink(c: Context<AppEnv>) {
  return page(c, 404, {
    title: 'This link does not work',
    text: 'It may have been cut off. Open it again from the message, or copy the whole link.',
  })
}

function unsubscribedPage(c: Context<AppEnv>, link: Link) {
  return page(c, 200, {
    title: `You will not get ${link.messages} from ${link.productName} again`,
    text: 'Did you change your mind?',
    button: { label: 'Subscribe again', action: `${link.path}/resubscribe` },
  })
}

export const unsubscribeRoutes = new Hono<AppEnv>()
  .get('/:token', async (c) => {
    const link = await readLink(c)
    if (!link) return badLink(c)
    if ((await lastUnsubscribed(c.env, link.recipient)) !== null) {
      return unsubscribedPage(c, link)
    }
    return page(c, 200, {
      title: `Stop ${link.messages} from ${link.productName}?`,
      text: `Press the button and ${link.productName} will not send you ${link.messages} any more.`,
      button: { label: 'Unsubscribe', action: link.path },
    })
  })
  // The page's button, and a mail app's own Unsubscribe button (RFC 8058, body
  // `List-Unsubscribe=One-Click`). Both mean the same, so the body is not read.
  .post('/:token', async (c) => {
    const link = await readLink(c)
    if (!link) return badLink(c)
    await getDb(c.env).batch(
      await suppress(c.env, link.recipient, 'link', Date.now()),
    )
    return unsubscribedPage(c, link)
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
