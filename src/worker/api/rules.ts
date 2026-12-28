import { Hono } from 'hono'
import type { Bindings } from '../env'
import { type AppEnv, jsonBody } from '../http'
import { lastChanges, revisionQuery } from '../services/changes'
import { sourceCounts } from '../services/counts'
import {
  createRule,
  deleteRule,
  newRuleBody,
  pauseRule,
  readReach,
  ruleEditBody,
  ruleTestBody,
  testRule,
  updateRule,
} from '../services/rule-writes'
import {
  listRules,
  previewBody,
  previewMessage,
  type RuleJson,
  readRuleAndFlow,
} from '../services/rules'
import { actorOf, ownProduct } from './own-product'
import { filters } from './query'

/** `/api/products/:id/rules…`. What a rule may hold: `services/rule-writes.ts`. */

/** Each rule as the screens show it: with who changed it last, `null` when the log does not have it. */
async function forScreen(env: Bindings, productId: string, list: RuleJson[]) {
  const ids = list.map((rule) => rule.id)
  const last = await lastChanges(env, productId, ids)
  return list.map((rule) => ({
    ...rule,
    last_change: last.get(rule.id) ?? null,
  }))
}

async function oneForScreen(env: Bindings, productId: string, rule: RuleJson) {
  const last = await lastChanges(env, productId, [rule.id])
  return { ...rule, last_change: last.get(rule.id) ?? null }
}

export const ruleRoutes = new Hono<AppEnv>()
  /** Oldest first; deleted rules, and those a flow took over, left out. */
  .get('/rules', ownProduct, async (c) => {
    const list = await listRules(c.env, c.var.productId)
    return c.json({ rules: await forScreen(c.env, c.var.productId, list) })
  })
  .post('/rules', ownProduct, jsonBody(newRuleBody), async (c) => {
    const { productId } = c.var
    const { rule, warning } = await createRule(
      c.env,
      productId,
      actorOf(c),
      c.req.valid('json'),
    )
    return c.json(
      { rule: await oneForScreen(c.env, productId, rule), warning },
      201,
    )
  })
  /**
   * The preview under the message: rendered with the latest stored event of
   * that name and its user's profile now. `event: null` when there is none yet.
   */
  .post('/rules/preview', ownProduct, jsonBody(previewBody), async (c) =>
    c.json(await previewMessage(c.env, c.var.productId, c.req.valid('json'))),
  )
  /** Per rule and flow: the people inside, and the messages sent in 7 days. */
  .get('/rules/counts', ownProduct, async (c) =>
    c.json({ counts: await sourceCounts(c.env, c.var.productId, Date.now()) }),
  )
  /** Also one that is a flow now; `flow` says which. */
  .get('/rules/:ruleId', ownProduct, async (c) => {
    const { productId } = c.var
    const ruleId = c.req.param('ruleId')
    const { rule, flow } = await readRuleAndFlow(c.env, productId, ruleId)
    return c.json({ rule: await oneForScreen(c.env, productId, rule), flow })
  })
  /** Any of the fields, and the `revision` they were read at: `409 changed` when it is not the stored one. */
  .patch('/rules/:ruleId', ownProduct, jsonBody(ruleEditBody), async (c) => {
    const { productId } = c.var
    const { rule, warning } = await updateRule(
      c.env,
      productId,
      actorOf(c),
      c.req.param('ruleId'),
      c.req.valid('json'),
    )
    return c.json({ rule: await oneForScreen(c.env, productId, rule), warning })
  })
  /** Holds its messages, and lets them go on. Neither changes the revision. */
  .post('/rules/:ruleId/pause', ownProduct, async (c) => {
    const { productId } = c.var
    const ruleId = c.req.param('ruleId')
    const rule = await pauseRule(c.env, productId, actorOf(c), ruleId, true)
    return c.json({ rule: await oneForScreen(c.env, productId, rule) })
  })
  .post('/rules/:ruleId/resume', ownProduct, async (c) => {
    const { productId } = c.var
    const ruleId = c.req.param('ruleId')
    const rule = await pauseRule(c.env, productId, actorOf(c), ruleId, false)
    return c.json({ rule: await oneForScreen(c.env, productId, rule) })
  })
  .post('/rules/:ruleId/test', ownProduct, jsonBody(ruleTestBody), async (c) =>
    c.json(
      await testRule(
        c.env,
        c.var.productId,
        c.req.param('ruleId'),
        c.req.valid('json').event_id,
      ),
    ),
  )
  .get('/rules/:ruleId/reach', ownProduct, async (c) =>
    c.json(await readReach(c.env, c.var.productId, c.req.param('ruleId'))),
  )
  .delete('/rules/:ruleId', ownProduct, filters(revisionQuery), async (c) => {
    const { revision } = c.req.valid('query')
    await deleteRule(
      c.env,
      c.var.productId,
      actorOf(c),
      c.req.param('ruleId'),
      revision === undefined ? undefined : Number(revision),
    )
    return c.json({ ok: true })
  })
