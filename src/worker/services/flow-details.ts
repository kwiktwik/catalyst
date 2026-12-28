import { getChannel, messagesName } from '../channels'
import type { Bindings } from '../env'
import { allSteps } from '../flows/check'
import type { FlowDraft } from '../flows/definition'
import { mostMessages } from '../flows/walk'
import { isoTime } from '../http'
import {
  fillMessage,
  parseObject,
  peopleReached,
  ruleReach,
} from '../rule-check'
import { readSensitive } from '../sensitive'
import { listChannels } from './channels'
import {
  checkWhole,
  draftOf,
  lastPublished,
  readFlow,
  requireFlow,
  unfinished,
} from './flows'
import { latestEvent } from './rules'

/**
 * What a person has to see before they approve a flow that an agent publishes
 * or deletes (docs/MCP.md, "Approvals"): the steps as they are live and as they
 * would be, every message filled in, whom it reaches, and who is inside.
 */
export async function flowDetails(
  env: Bindings,
  productId: string,
  flowId: string,
  {
    publish,
    people,
    problem,
  }: {
    /** `false`: it is to be deleted. */
    publish: boolean
    /** What happens to the people on an older version. */
    people: 'finish' | 'stop'
    /** Why it cannot be approved, when that is known already. */
    problem: string | null
  },
) {
  const now = Date.now()
  const row = await requireFlow(env, productId, flowId)
  const draft = draftOf(row)
  const [sensitive, flow, live, checked, channels] = await Promise.all([
    readSensitive(env, productId),
    readFlow(env, productId, flowId),
    lastPublished(env, row),
    publish ? checkWhole(env, productId, draft) : null,
    listChannels(env, productId),
  ])
  // What would be stored: each message completed from its template.
  const next = (
    publish ? (checked?.flow ?? draft) : (live?.definition ?? draft)
  ) as FlowDraft
  const { event: eventName, conditions } = next.trigger
  const [reach, reached, event] = await Promise.all([
    ruleReach(
      env,
      productId,
      { eventName, conditions: JSON.stringify(conditions) },
      now,
    ),
    peopleReached(env, productId, eventName, now),
    latestEvent(env, productId, eventName),
  ])
  const channelOf = (id: string | null) =>
    channels.find(({ channel }) => channel.id === id)?.channel
  const messages = await Promise.all(
    [...allSteps(next.steps)]
      .filter((step) => step.type === 'message')
      .map(async (step) => {
        const adapter = getChannel(channelOf(step.channel_id)?.kind ?? '')
        return {
          step_id: step.id,
          medium: adapter?.medium ?? null,
          /** Filled in with `event`; `null` without one, or without its channel. */
          filled:
            event && adapter
              ? await fillMessage(env, productId, adapter, step.message, event)
              : null,
        }
      }),
  )
  const mediums = new Set(
    messages.flatMap(({ medium }) => (medium === null ? [] : [medium])),
  )
  const [medium] = mediums
  const refused = checked?.problems.length
    ? unfinished(checked.problems, 'publish it').message
    : null
  return {
    flow,
    /** `null` before the first publish. */
    live,
    next,
    people,
    /** Every channel it names or named, by id; one that was removed is not there. */
    channels: channels.map(({ channel: { id, name, kind } }) => ({
      id,
      name,
      kind,
    })),
    reach: { ...reach, people: reached },
    most_messages: mostMessages(next.steps),
    /** What they are called together: "emails", or "messages" when they are of more than one kind. */
    messages_name:
      medium !== undefined && mediums.size === 1
        ? messagesName(medium)
        : 'messages',
    /** Whose event and traits the messages are filled in with. */
    event: event && {
      event_id: event.eventId,
      user_id: event.userId,
      received_at: isoTime(event.receivedAt),
      properties: sensitive.properties(parseObject(event.properties)),
    },
    messages: messages.map(({ step_id, filled }) => ({
      step_id,
      fields: filled?.fields ?? null,
    })),
    /** What would refuse it if it were approved now. */
    problem: problem ?? refused,
    warnings: checked?.warnings ?? [],
  }
}
