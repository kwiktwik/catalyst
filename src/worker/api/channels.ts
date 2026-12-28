import { Hono } from 'hono'
import { callbackToken } from '../crypto'
import { type AppEnv, isoTime, jsonBody } from '../http'
import { revisionQuery } from '../services/changes'
import {
  channelEditBody,
  channelTestBody,
  connectChannel,
  newChannelBody,
  removeChannel,
  testChannel,
  updateChannel,
} from '../services/channel-writes'
import {
  channelCallback,
  channelJson,
  listChannelKinds,
  listChannels,
  listTemplates,
  openConfigOrNull,
} from '../services/channels'
import { actorOf, ownProduct } from './own-product'
import { filters } from './query'

/** `/api/channel-kinds` and `/api/products/:id/channels…`. */

export const channelKindRoutes = new Hono<AppEnv>()
  /** Every registered kind with the fields its forms are drawn from. */
  .get('/', (c) => c.json({ kinds: listChannelKinds() }))

export const channelRoutes = new Hono<AppEnv>()
  .get('/channels', ownProduct, async (c) => {
    const rows = await listChannels(c.env, c.var.productId)
    const list = await Promise.all(
      rows.map(async ({ channel, lastSentAt }) => ({
        ...channelJson(channel, await openConfigOrNull(c.env, channel)),
        /** `null`: no message of a rule went out through it yet. */
        last_sent_at: isoTime(lastSentAt),
      })),
    )
    return c.json({ channels: list })
  })
  .post('/channels', ownProduct, jsonBody(newChannelBody), async (c) => {
    const channel = await connectChannel(
      c.env,
      c.var.productId,
      actorOf(c),
      c.req.valid('json'),
    )
    return c.json({ channel }, 201)
  })
  /** The name, the config or both, and the `revision` they were read at: `409 changed` when it is not the stored one. */
  .patch(
    '/channels/:channelId',
    ownProduct,
    jsonBody(channelEditBody),
    async (c) =>
      c.json({
        channel: await updateChannel(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.param('channelId'),
          c.req.valid('json'),
        ),
      }),
  )
  .delete(
    '/channels/:channelId',
    ownProduct,
    filters(revisionQuery),
    async (c) => {
      const { revision } = c.req.valid('query')
      await removeChannel(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.param('channelId'),
        revision === undefined ? undefined : Number(revision),
      )
      return c.json({ ok: true })
    },
  )
  /**
   * The provider's templates, read now. When they cannot be read the list is
   * empty and `problem` says why and what to do, which the screens show as it is.
   */
  .get('/channels/:channelId/templates', ownProduct, async (c) => {
    return c.json(
      await listTemplates(c.env, c.var.productId, c.req.param('channelId')),
    )
  })
  /** What to paste at the provider so it reports deliveries and replies (`src/worker/callbacks.ts` receives them). */
  .get('/channels/:channelId/callback', ownProduct, async (c) => {
    const channelId = c.req.param('channelId')
    const setup = await channelCallback(c.env, c.var.productId, channelId)
    return c.json({
      ...setup,
      token: setup.uses_token
        ? await callbackToken(c.env.ENCRYPTION_KEY, channelId)
        : null,
    })
  })
  /** Sends one message with a sample event and user. */
  .post(
    '/channels/:channelId/test',
    ownProduct,
    jsonBody(channelTestBody),
    async (c) =>
      c.json(
        await testChannel(
          c.env,
          c.var.productId,
          c.req.param('channelId'),
          c.req.valid('json'),
        ),
      ),
  )
