import { Hono } from 'hono'
import type { AppEnv } from '../http'
import { onlyPreview } from '../preview'
import { convertRule } from '../services/convert'
import {
  flowGoal,
  flowPeople,
  flowsOfPerson,
  peopleAtFilters,
  peopleAtStep,
  removeFromFlow,
} from '../services/flow-people'
import { actorOf, ownProduct } from './own-product'
import { filters } from './query'

/**
 * Where people are in flows, and a rule that becomes one, while the preview
 * feature `flows` is on. Its paths are among those of flows, users and rules.
 */
const flowsOn = onlyPreview('flows')

export const flowPeopleRoutes = new Hono<AppEnv>()
  /** Per step of the live version: who waits there now, and who passed it in 30 days. */
  .get('/flows/:flowId/people', flowsOn, ownProduct, async (c) =>
    c.json(
      await flowPeople(
        c.env,
        c.var.productId,
        c.req.param('flowId'),
        Date.now(),
      ),
    ),
  )
  /** How many did the goal, of those who entered and those held out. By itself: it reads every person of 30 days. */
  .get('/flows/:flowId/goal', flowsOn, ownProduct, async (c) =>
    c.json(
      await flowGoal(c.env, c.var.productId, c.req.param('flowId'), Date.now()),
    ),
  )
  /** The people at one step, 50 a page, the one whose wait ends first on top. */
  .get(
    '/flows/:flowId/people/:stepId',
    flowsOn,
    ownProduct,
    filters(peopleAtFilters),
    async (c) =>
      c.json(
        await peopleAtStep(
          c.env,
          c.var.productId,
          c.req.param('flowId'),
          c.req.param('stepId'),
          c.req.valid('query'),
        ),
      ),
  )
  .get('/users/:userId/flows', flowsOn, ownProduct, async (c) =>
    c.json(await flowsOfPerson(c.env, c.var.productId, c.req.param('userId'))),
  )
  .delete('/users/:userId/flows/:flowId', flowsOn, ownProduct, async (c) =>
    c.json(
      await removeFromFlow(
        c.env,
        c.var.productId,
        actorOf(c),
        c.req.param('userId'),
        c.req.param('flowId'),
      ),
    ),
  )
  /** The draft of a flow that does what the rule does: `201`, or `200` when the rule has one already. */
  .post('/rules/:ruleId/convert', flowsOn, ownProduct, async (c) => {
    const { flow, made } = await convertRule(
      c.env,
      c.var.productId,
      actorOf(c),
      c.req.param('ruleId'),
    )
    return c.json({ flow }, made ? 201 : 200)
  })
