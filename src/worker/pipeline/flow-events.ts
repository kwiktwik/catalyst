import { z } from 'zod'
import { sha256Hex } from '../crypto'
import type { FlowEntry } from '../db/schema'
import type { Bindings } from '../env'
import type { Flow } from '../flows/definition'
import { isHeldOut } from '../flows/holdout'
import { keyValueSql, runKeyOf, startValueSql } from '../flows/key'
import { limits } from '../limits'
import { idsOfPerson } from '../merges'
import { convertedReason, liveVersionOf } from './converted'
import { deliveryId } from './deliveries'
import { publishRuns } from './flow-runs'
import { type MatchInput, tooOld } from './match'
import {
  type FlowOutcome,
  flowOutcome,
  keyMissing,
  mergeOutcomes,
  readOutcomes,
} from './outcomes'

/**
 * What one stored event does to flows (docs/FLOWS.md, "Running"): it takes
 * people out of the flows it is an exit event of, then starts the live flows
 * it is the trigger of. That is decided once per event, in one batch.
 */

/** The flow part of an event alone, when it failed after the event's rules were done. */
export const flowEventMessage = z.object({
  type: z.literal('flow_event'),
  product_id: z.string().min(1),
  event_id: z.string().min(1),
})

export type FlowEventMessage = z.infer<typeof flowEventMessage>

type EventRow = {
  user_id: string
  name: string
  occurred_at: number
  received_at: number
  properties: string
  outcomes: string | null
  flows_decided_at: number | null
  traits: string | null
}

type LiveFlow = {
  id: string
  version_id: string
  trigger: string
  entry: FlowEntry
  no_reentry_seconds: number | null
  holdout_percent: number | null
  key: string | null
  /** What the event has at the key. */
  key_value: string | null
  /** The rule it was made from. */
  source_rule_id: string | null
}

/** The first 32 hex of SHA-256(`flow_id:event_id`): one flow and one event make one run, or one holdout. */
async function entryHash(flowId: string, eventId: string): Promise<string> {
  return (await sha256Hex(`${flowId}:${eventId}`)).slice(0, 32)
}

/**
 * Nobody has decided this event, its outcomes are as they were read, and every
 * flow it was matched against still has the version that was read: "Stop
 * everyone on the old version" may have ended its runs a moment ago, and a run
 * started now would be one it missed. A flow that is no longer on is left out:
 * it starts nothing anyway. The event still belongs to the user it was read
 * with, and nobody merged that one into another since. `?1` is the product, `?2` the event, `?3` the
 * outcomes and `?4` the versions, with the user in an entry of its own. Every statement of the batch asks for it, so
 * the batch applies whole or not at all.
 */
const undecided = `e.product_id = ?1 AND e.event_id = ?2 AND e.flows_decided_at IS NULL AND e.outcomes IS ?3
  AND e.user_id = (SELECT q.value->>'user' FROM json_each(?4) q WHERE q.value->>'user' IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM user_merges m WHERE m.product_id = e.product_id AND m.user_id = e.user_id)
  AND NOT EXISTS (
    SELECT 1 FROM json_each(?4) q
    JOIN flows f ON f.id = q.value->>'flow' AND f.status = 'on' AND f.deleted_at IS NULL
    WHERE ${liveVersionOf} IS NOT q.value->>'version'
  )`

/** A run or a holdout `r` is of the person of the event `e`. */
const ofPerson = `r.user_id IN ${idsOfPerson('e.product_id', 'e.user_id')}`

/**
 * The person entered the flow less than its `no_reentry_seconds` before the
 * event `e` was received, on any version. `r` is a run of theirs in that flow.
 */
const enteredRecently = `r.created_at > e.received_at - (
    SELECT q.value->>'no_reentry_ms' FROM json_each(?4) q WHERE q.value->>'flow' = r.flow_id
  )`

/**
 * The run `r` of the person counts for this event: its flow has no key now, or
 * the event that started it has the same value there, whatever version it is on.
 */
const sameValue = `EXISTS (
    SELECT 1 FROM json_each(?4) q WHERE q.value->>'flow' = r.flow_id AND (
      q.value->>'key' IS NULL OR ${startValueSql('r', "q.value->>'key'")} = q.value->>'key_value')
  )`

/** The same for a holdout `r`, which keeps its value itself. */
const sameHeldValue = `EXISTS (
    SELECT 1 FROM json_each(?4) q WHERE q.value->>'flow' = r.flow_id AND (
      q.value->>'key' IS NULL OR r.run_key = q.value->>'key' || '=' || (q.value->>'key_value'))
  )`

/**
 * The flow `f` would take in the person of the event `e` now: they are not
 * inside, did not come in too short a while ago, and the rule behind the flow
 * did not use the event. `?8` is the entry, `?11` the rule's message.
 */
const mayEnter = `NOT (?8 = 'once_at_a_time' AND EXISTS (
    SELECT 1 FROM flow_runs r
    WHERE r.product_id = e.product_id AND ${ofPerson} AND r.flow_id = f.id
      AND r.status = 'active' AND ${sameValue}
  )) AND NOT EXISTS (
    SELECT 1 FROM flow_runs r
    WHERE r.product_id = e.product_id AND ${ofPerson} AND r.flow_id = f.id
      AND ${enteredRecently} AND ${sameValue}
  ) AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.id = ?11)`

/**
 * The outcome `o` of the event `e` is about a flow that held the person out:
 * for this event, or for an earlier one in the time of its
 * `no_reentry_seconds`. `?7` are the flows that hold them out now.
 */
const heldOutOf = `(o.value->>'flow_id' IN (SELECT value FROM json_each(?7)) AND EXISTS (
    SELECT 1 FROM flow_holdouts r
    WHERE r.product_id = ?1 AND ${ofPerson} AND r.flow_id = o.value->>'flow_id'
      AND (r.event_id = ?2 OR (${enteredRecently} AND ${sameHeldValue}))
  ))`

/** SQL: the key of the version `v`. */
const keyOfVersion = `json_extract(v.definition, '$.key')`

/**
 * Two D1 calls. Throws when another run of the same event wrote in between, its
 * user was merged, or a flow got a new version; the caller tries again with a message of its own.
 */
export async function decideFlows(
  env: Bindings,
  { product_id: productId, event_id: eventId }: Omit<FlowEventMessage, 'type'>,
  now: number,
): Promise<void> {
  const ofEvent = (sql: string) => env.DB.prepare(sql).bind(productId, eventId)
  const [, events, flows, started] = await env.DB.batch([
    // Stored just before its user was merged: it goes first, so all below is
    // about the person they are now.
    ofEvent(
      `UPDATE events SET user_id = (
         SELECT m.into_user_id FROM user_merges m WHERE m.product_id = events.product_id AND m.user_id = events.user_id)
       WHERE product_id = ?1 AND event_id = ?2 AND EXISTS (
         SELECT 1 FROM user_merges m WHERE m.product_id = events.product_id AND m.user_id = events.user_id)`,
    ),
    ofEvent(
      `SELECT e.user_id, e.name, e.occurred_at, e.received_at, e.properties, e.outcomes, e.flows_decided_at, u.traits
       FROM events e
       JOIN products p ON p.id = e.product_id AND p.deleted_at IS NULL
       LEFT JOIN profiles u ON u.product_id = e.product_id AND u.user_id = e.user_id
       WHERE e.product_id = ?1 AND e.event_id = ?2`,
    ),
    ofEvent(
      `SELECT f.id, v.id AS version_id, json_extract(v.definition, '$.trigger') AS trigger,
         json_extract(v.definition, '$.entry') AS entry,
         json_extract(v.definition, '$.no_reentry_seconds') AS no_reentry_seconds, f.source_rule_id,
         json_extract(v.definition, '$.holdout_percent') AS holdout_percent,
         ${keyOfVersion} AS key, ${keyValueSql('e.properties', keyOfVersion)} AS key_value
       FROM events e
       JOIN flows f ON f.product_id = e.product_id AND f.status = 'on' AND f.deleted_at IS NULL
       JOIN flow_versions v ON v.id = ${liveVersionOf}
       WHERE e.product_id = ?1 AND e.event_id = ?2 AND e.flows_decided_at IS NULL
         AND json_extract(v.definition, '$.trigger.event') = e.name
       ORDER BY f.created_at, f.id`,
    ),
    // Started by an earlier copy of this event, which may have died before it published them.
    ofEvent(
      `SELECT id FROM flow_runs
       WHERE product_id = ?1 AND event_id = ?2 AND status = 'active' AND step_id IS NULL`,
    ),
  ])
  const event = events?.results[0] as EventRow | undefined
  // Its user or its product was deleted a moment ago.
  if (!event) return
  if (event.flows_decided_at !== null) {
    const rows = (started?.results ?? []) as { id: string }[]
    await publishRuns(
      env,
      rows.map((row) => row.id),
    )
    return
  }

  const input: MatchInput = {
    properties: JSON.parse(event.properties) as MatchInput['properties'],
    traits: JSON.parse(event.traits ?? '{}') as MatchInput['traits'],
  }
  // An old event (an import of history) starts nothing. It still ends runs, as it stops a rule's "unless".
  const listening = tooOld(event.occurred_at, event.received_at)
    ? []
    : ((flows?.results ?? []) as LiveFlow[])
  const outcomes: FlowOutcome[] = listening.map((flow) => {
    const trigger = JSON.parse(flow.trigger) as Flow['trigger']
    const outcome = flowOutcome(flow.id, trigger.conditions, input)
    return outcome.result === 'matched' &&
      flow.key !== null &&
      flow.key_value === null
      ? keyMissing(flow.id, flow.key, input)
      : outcome
  })
  const matched = await Promise.all(
    listening
      .filter((_, index) => outcomes[index]?.result === 'matched')
      .map(async (flow) => ({
        ...flow,
        heldOut: await isHeldOut(flow.id, event.user_id, flow.holdout_percent),
        runId: `run_${await entryHash(flow.id, eventId)}`,
        holdoutId: `hold_${await entryHash(flow.id, eventId)}`,
        // What the rule's own message for this event is called.
        ruleMessageId:
          flow.source_rule_id === null
            ? null
            : await deliveryId(flow.source_rule_id, eventId),
      })),
  )

  const starting = matched.filter((flow) => !flow.heldOut)
  const holdingOut = matched.filter((flow) => flow.heldOut)

  const versionsRead = JSON.stringify([
    { user: event.user_id },
    ...listening.map((flow) => ({
      flow: flow.id,
      version: flow.version_id,
      no_reentry_ms:
        flow.no_reentry_seconds === null
          ? null
          : flow.no_reentry_seconds * 1000,
      key: flow.key,
      key_value: flow.key_value,
    })),
  ])
  const write = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(sql).bind(
      productId,
      eventId,
      event.outcomes,
      versionsRead,
      ...values,
    )
  const results = await env.DB.batch([
    // Exits come before starts. Each run leaves on the exit events of the
    // version it is on, and with a key there only on one with its own value.
    write(
      `UPDATE flow_runs SET status = 'ended', exit_reason = 'exit_event_happened', step_id = NULL,
         due_at = NULL, lease_until = NULL, updated_at = ?8
       WHERE product_id = ?1 AND user_id = ?5 AND status = 'active'
         AND EXISTS (SELECT 1 FROM events e WHERE ${undecided})
         AND EXISTS (
           SELECT 1 FROM flow_versions v, json_each(v.definition, '$.exit_events') x
           WHERE v.id = flow_runs.version_id AND x.value = ?6 AND (
             ${keyOfVersion} IS NULL OR ${startValueSql('flow_runs', keyOfVersion)} = (
               SELECT ${keyValueSql('e.properties', keyOfVersion)} FROM events e
               WHERE e.product_id = ?1 AND e.event_id = ?2
             )
           )
         )
         AND (
           SELECT t.occurred_at FROM events t
           WHERE t.product_id = flow_runs.product_id AND t.event_id = flow_runs.event_id
         ) < ?7`,
      event.user_id,
      event.name,
      event.occurred_at,
      now,
    ),
    // The index `flow_runs_one_active` turns away a person who is inside. It
    // does not see a run from when the flow took them every time, or had
    // another key. An event the rule behind the flow already used starts nothing.
    ...starting.map((flow) =>
      write(
        `INSERT INTO flow_runs (id, product_id, flow_id, version_id, event_id, user_id, entry,
           due_at, lease_until, status, created_at, updated_at, run_key)
         SELECT ?5, e.product_id, f.id, ?7, e.event_id, e.user_id, ?8, ?9, ?10, 'active', ?9, ?9, ?12
         FROM events e JOIN flows f ON f.id = ?6 AND f.status = 'on' AND f.deleted_at IS NULL
         WHERE ${undecided} AND ${mayEnter}
         ON CONFLICT DO NOTHING`,
        flow.runId,
        flow.id,
        flow.version_id,
        flow.entry,
        now,
        now + limits.leaseQueuedMs,
        flow.ruleMessageId,
        runKeyOf(flow.key, flow.key_value),
      ),
    ),
    // A run that started takes the event from the rule, too (`converted.ts`).
    ...starting.flatMap((flow) =>
      flow.ruleMessageId === null
        ? []
        : [
            write(
              `INSERT INTO deliveries (id, product_id, rule_id, event_id, user_id, channel_id,
                 status, reason, attempts, created_at, updated_at, flow_run_id)
               SELECT ?5, r.product_id, ?6, r.event_id, r.user_id,
                 coalesce((SELECT s.channel_id FROM rules s WHERE s.id = ?6), ''),
                 'skipped', '${convertedReason}', 0, ?8, ?8, r.id
               FROM flow_runs r
               WHERE r.id = ?7 AND EXISTS (SELECT 1 FROM events e WHERE ${undecided})
               ON CONFLICT DO NOTHING`,
              flow.ruleMessageId,
              flow.source_rule_id,
              flow.runId,
              now,
            ),
          ],
    ),
    // Who is held out gets a row and an event to post where the others get a
    // run, and by the same rules: not while they are inside, and with
    // `no_reentry_seconds` not again before that time is over.
    ...holdingOut.flatMap((flow) => [
      write(
        `INSERT INTO flow_holdouts (id, product_id, flow_id, event_id, user_id, run_key, created_at)
         SELECT ?5, e.product_id, f.id, e.event_id, e.user_id, ?7, ?9
         FROM events e JOIN flows f ON f.id = ?6 AND f.status = 'on' AND f.deleted_at IS NULL
         WHERE ${undecided} AND ${mayEnter} AND NOT EXISTS (
           SELECT 1 FROM flow_holdouts r
           WHERE r.product_id = e.product_id AND ${ofPerson} AND r.flow_id = f.id
             AND ${enteredRecently} AND ${sameHeldValue}
         )
         ON CONFLICT DO NOTHING`,
        flow.holdoutId,
        flow.id,
        runKeyOf(flow.key, flow.key_value),
        flow.entry,
        now,
        null,
        flow.ruleMessageId,
      ),
      write(
        `INSERT INTO message_events (id, product_id, type, at, delivery_id, rule_id, rule_name, event_id, user_id, reason, transactional, due_at)
         SELECT 'mev_' || lower(hex(randomblob(16))), h.product_id, 'skipped', h.created_at, '', f.id, f.name,
           h.event_id, h.user_id, 'holdout', 0, h.created_at
         FROM flow_holdouts h JOIN flows f ON f.id = h.flow_id
         WHERE h.id = ?5 AND EXISTS (SELECT 1 FROM events e WHERE ${undecided})
           AND EXISTS (SELECT 1 FROM message_event_urls u WHERE u.product_id = ?1)`,
        flow.holdoutId,
      ),
    ]),
    // Last: it closes the event. A flow that matched and has no run here found
    // the person inside, or took them in too short a while ago, or was turned
    // off a moment ago, or came after the rule it replaces; then it did nothing.
    write(
      `UPDATE events AS e SET flows_decided_at = ?5, outcomes = CASE WHEN ?6 IS NULL THEN e.outcomes ELSE (
         SELECT json_group_array(json(CASE
           WHEN o.value->>'flow_id' IS NOT NULL AND o.value->>'result' = 'matched' AND NOT EXISTS (
             SELECT 1 FROM flow_runs r
             WHERE r.product_id = ?1 AND r.event_id = ?2 AND r.flow_id = o.value->>'flow_id'
           ) THEN json_set(o.value, '$.result', CASE WHEN EXISTS (
             SELECT 1 FROM flow_runs r
             WHERE r.product_id = ?1 AND ${ofPerson} AND r.flow_id = o.value->>'flow_id'
               AND ${enteredRecently} AND ${sameValue}
           ) THEN 'entered_recently' WHEN ${heldOutOf} AND NOT (o.value->>'flow_id' IN (
             SELECT value FROM json_each(?8)
           ) AND EXISTS (
             SELECT 1 FROM flow_runs r
             WHERE r.product_id = ?1 AND ${ofPerson} AND r.flow_id = o.value->>'flow_id'
               AND r.status = 'active' AND ${sameValue}
           )) THEN 'held_out' ELSE 'already_in_flow' END)
           ELSE o.value END))
         FROM json_each(?6) o
         WHERE o.value->>'flow_id' IS NULL OR o.value->>'result' <> 'matched' OR EXISTS (
           SELECT 1 FROM flow_runs r
           WHERE r.product_id = ?1 AND ${ofPerson} AND r.flow_id = o.value->>'flow_id'
             AND (r.event_id = ?2 OR ((r.status = 'active' OR ${enteredRecently}) AND ${sameValue} AND NOT EXISTS (
               SELECT 1 FROM flows f JOIN deliveries d ON d.rule_id = f.source_rule_id
               WHERE f.id = r.flow_id AND d.product_id = ?1 AND d.event_id = ?2
             )))
         ) OR ${heldOutOf}
       ) END
       WHERE ${undecided}`,
      now,
      outcomes.length === 0
        ? null
        : JSON.stringify(
            mergeOutcomes(readOutcomes(event.outcomes), [], outcomes),
          ),
      JSON.stringify(holdingOut.map((flow) => flow.id)),
      JSON.stringify(
        holdingOut
          .filter((flow) => flow.entry === 'once_at_a_time')
          .map((flow) => flow.id),
      ),
    ),
  ])
  if (results.at(-1)?.meta.changes === 0) {
    throw new Error(
      'Another run of this event, a publish or a merge wrote at the same time.',
    )
  }
  await publishRuns(
    env,
    starting
      .filter((_, index) => results[index + 1]?.meta.changes === 1)
      .map((flow) => flow.runId),
  )
}
