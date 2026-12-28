import { Hono } from 'hono'
import { z } from 'zod'
import { type AppEnv, jsonBody } from '../http'
import { onlyPreview } from '../preview'
import { lastChanges, revisionQuery } from '../services/changes'
import { flowSendBody, sendFlowMessages } from '../services/flow-send'
import {
  checkFlowDraft,
  copyFlow,
  createFlow,
  deleteFlow,
  flowCopyBody,
  flowEditBody,
  flowPublishBody,
  flowTestBody,
  flowTurnOffBody,
  listFlows,
  newFlowBody,
  pauseFlow,
  publishFlow,
  readFlow,
  testFlow,
  turnOffFlow,
  updateFlow,
} from '../services/flows'
import { actorOf, ownProduct } from './own-product'
import { filters } from './query'

const checkQuery = z.object({
  /** `skip`: do not ask the providers for their templates. */
  templates: z.literal('skip').optional(),
})

/** `/api/products/:id/flows…`, while the preview feature `flows` is on. */
export const flowRoutes = new Hono<AppEnv>()
  // Not `*`: these paths are shared with every other route of a product.
  .use('/flows', onlyPreview('flows'))
  .use('/flows/*', onlyPreview('flows'))
  .get('/flows', ownProduct, async (c) => {
    const { productId } = c.var
    const list = await listFlows(c.env, productId)
    const ids = list.map((flow) => flow.id)
    const last = await lastChanges(c.env, productId, ids)
    return c.json({
      flows: list.map((flow) => ({
        ...flow,
        /** `null` when the log does not have it. */
        last_change: last.get(flow.id) ?? null,
      })),
    })
  })
  .post('/flows', ownProduct, jsonBody(newFlowBody), async (c) =>
    c.json(
      {
        flow: await createFlow(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.valid('json'),
        ),
      },
      201,
    ),
  )
  .get('/flows/:flowId', ownProduct, async (c) => {
    const { productId } = c.var
    const flow = await readFlow(c.env, productId, c.req.param('flowId'))
    const last = await lastChanges(c.env, productId, [flow.id])
    return c.json({
      flow,
      /** `null` when the log does not have it. */
      last_change: last.get(flow.id) ?? null,
    })
  })
  /** The name, the whole draft or both, and the `revision` they were read at: `409 changed` when it is not the stored one. */
  .patch('/flows/:flowId', ownProduct, jsonBody(flowEditBody), async (c) =>
    c.json({
      flow: await updateFlow(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.param('flowId'),
        c.req.valid('json'),
      ),
    }),
  )
  .get('/flows/:flowId/check', ownProduct, filters(checkQuery), async (c) =>
    c.json(
      await checkFlowDraft(c.env, c.var.productId, c.req.param('flowId'), {
        templates: c.req.valid('query').templates !== 'skip',
      }),
    ),
  )
  .post('/flows/:flowId/test', ownProduct, jsonBody(flowTestBody), async (c) =>
    c.json(
      await testFlow(
        c.env,
        c.var.productId,
        c.req.param('flowId'),
        c.req.valid('json').event_id,
      ),
    ),
  )
  /** "Send to me": the messages Test showed, to one typed address. */
  .post('/flows/:flowId/send', ownProduct, jsonBody(flowSendBody), async (c) =>
    c.json(
      await sendFlowMessages(
        c.env,
        c.var.productId,
        c.req.param('flowId'),
        c.req.valid('json'),
      ),
    ),
  )
  /** The draft, in another product of the account: `{ product_id }`. */
  .post('/flows/:flowId/copy', ownProduct, jsonBody(flowCopyBody), async (c) =>
    c.json(
      await copyFlow(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.param('flowId'),
        c.req.valid('json'),
      ),
      201,
    ),
  )
  /** The draft goes live, and the flow is on. `{ people: 'stop' }` also stops everyone on an older version. */
  .post(
    '/flows/:flowId/publish',
    ownProduct,
    jsonBody(flowPublishBody),
    async (c) =>
      c.json(
        await publishFlow(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.param('flowId'),
          c.req.valid('json'),
        ),
      ),
  )
  /** `{ people: 'stop' | 'finish' }`; without it, everyone inside stops. */
  .post(
    '/flows/:flowId/turn-off',
    ownProduct,
    jsonBody(flowTurnOffBody),
    async (c) =>
      c.json({
        flow: await turnOffFlow(
          c.env,
          c.var.productId,
          actorOf(c),
          c.req.param('flowId'),
          c.req.valid('json'),
        ),
      }),
  )
  /** Holds its messages, and lets them go on. Neither changes the revision. */
  .post('/flows/:flowId/pause', ownProduct, async (c) => {
    const { productId } = c.var
    const flowId = c.req.param('flowId')
    return c.json({
      flow: await pauseFlow(c.env, productId, actorOf(c), flowId, true),
    })
  })
  .post('/flows/:flowId/resume', ownProduct, async (c) => {
    const { productId } = c.var
    const flowId = c.req.param('flowId')
    return c.json({
      flow: await pauseFlow(c.env, productId, actorOf(c), flowId, false),
    })
  })
  .delete('/flows/:flowId', ownProduct, filters(revisionQuery), async (c) => {
    const { revision } = c.req.valid('query')
    await deleteFlow(
      c.env,
      c.var.productId,
      actorOf(c),
      c.req.param('flowId'),
      revision === undefined ? undefined : Number(revision),
    )
    return c.json({ ok: true })
  })
