import type { Bindings } from '../env'
import type { FlowWarning } from '../flows/check'
import type { DraftStep, FlowDraft } from '../flows/definition'
import { keyProblem, keyValueSql } from '../flows/key'
import { stepsInOrder } from '../flows/words'
import { limits } from '../limits'

/** What the check says of a flow's key, from the events that came in (docs/FLOWS.md, "One run per order"). */

const dayMs = 24 * 60 * 60 * 1000

const eventsAsked = (steps: DraftStep[]): string[] =>
  stepsInOrder(steps).flatMap((step) =>
    step.type === 'condition' ? step.all.flatMap((one) => one.event ?? []) : [],
  )

/** A warning for each event of the flow that lately came without the key's property. */
export async function keyWarnings(
  env: Bindings,
  productId: string,
  { key, trigger, exit_events, steps, goal }: FlowDraft,
  now: number,
): Promise<FlowWarning[]> {
  if (key === undefined || keyProblem(key) !== null) return []
  const uses = [
    {
      name: trigger.event,
      field: 'trigger.event',
      means: 'Such an event starts nothing.',
    },
    ...exit_events.map((name, index) => ({
      name,
      field: `exit_events.${index}`,
      means: 'Such an event takes nobody out of the flow.',
    })),
    ...[...new Set(eventsAsked(steps))].map((name) => ({
      name,
      field: 'key',
      means: 'Such an event does not count for the conditions that ask for it.',
    })),
    ...(goal
      ? [
          {
            name: goal.event,
            field: 'goal.event',
            means: 'Such an event does not count as the goal.',
          },
        ]
      : []),
  ].filter(({ name }) => name !== '')
  if (uses.length === 0) return []
  const results = await env.DB.batch<{ total: number; without: number }>(
    uses.map(({ name }) =>
      env.DB.prepare(
        `SELECT count(*) AS total, count(*) - count(value) AS without FROM (
           SELECT ${keyValueSql('e.properties', '?3')} AS value FROM events e
           WHERE e.product_id = ?1 AND e.name = ?2 AND e.received_at > ?4 AND e.sample = 0
           ORDER BY e.received_at DESC LIMIT ?5)`,
      ).bind(
        productId,
        name,
        key,
        now - limits.flowKeyDays * dayMs,
        limits.flowKeyEvents,
      ),
    ),
  )
  return uses.flatMap(({ name, field, means }, index) => {
    const { total = 0, without = 0 } = results[index]?.results[0] ?? {}
    if (without === 0) return []
    const which =
      total === 1 ? 'The latest' : `${without} of the latest ${total}`
    return [
      {
        step_id: null,
        field,
        message: `${which} ${name} ${total === 1 ? 'event has' : 'events have'} no usable ${key}. ${means}`,
      },
    ]
  })
}
