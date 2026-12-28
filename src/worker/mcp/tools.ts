import { z } from 'zod'
import type { Bindings } from '../env'
import {
  deliveryFix,
  deliverySentence,
  flowMomentSentence,
  isOver,
  notSentAgainSentence,
  outcomeSentence,
  wholeEventSentence,
} from '../explain'
import { isoTime } from '../http'
import { previewOn } from '../preview'
import {
  channelCallback,
  channelSummary,
  findChannel,
  listChannelKinds,
  listChannels,
  listTemplates,
} from '../services/channels'
import {
  type EventJson,
  eventFilters,
  listEventNames,
  listEvents,
  readEvent,
} from '../services/events'
import { flowsOfPerson } from '../services/flow-people'
import { listMessageCaps } from '../services/message-caps'
import { readMessageEvents } from '../services/message-events'
import {
  type DeliveryJson,
  listMessages,
  messageFilters,
  readMessage,
  sourceExists,
} from '../services/messages'
import { readPerson, readTimeline } from '../services/people'
import { notFound, Refusal } from '../services/refusal'
import { readRetention } from '../services/retention'
import { requireRule } from '../services/rule-writes'
import {
  listRules,
  previewBody,
  previewMessage,
  withChannel,
} from '../services/rules'
import { readSensitiveKeys } from '../services/sensitive-keys'
import { listWriteKeys } from '../services/write-keys'
import { productStatus, stepIds } from '../status'
import { approvalTools, buildTools, onlyIf } from './build-tools'
import { flowReadTools, flowTools } from './flow-tools'
import { flowGuide, guideFor } from './guide'
import { dataKey, maskAnyAddress } from './redact'
import {
  before,
  brief,
  channelIds,
  fixJson,
  id,
  pageOf,
  personHelp,
  requirePerson,
  ruleIds,
  ruleOut,
  screen,
  userId,
} from './shared'
import { dataNote, type Tool, type ToolContext, tool } from './tool'

/** The tools of `/mcp` that only read, by job (docs/MCP.md). `build-tools.ts` has the others. */

const iso = (time: string) => time

function messageJson(
  context: ToolContext,
  delivery: DeliveryJson,
  { whole }: { whole: boolean },
) {
  return {
    message_id: delivery.id,
    status: delivery.status,
    why: deliverySentence(delivery, iso),
    fix: fixJson(context, deliveryFix(delivery), delivery),
    event_id: delivery.event_id,
    user_id: delivery.user_id,
    /** Of the rule or the flow it is from: the other one's id is `null`. */
    rule_id: delivery.flow_id === null ? delivery.rule_id : null,
    flow_id: delivery.flow_id,
    rule_name: delivery.rule_name,
    rule_deleted: delivery.rule_deleted,
    channel_id: delivery.channel_id,
    channel_name: delivery.channel_name,
    channel_removed: delivery.channel_removed,
    transactional: delivery.transactional,
    attempts: delivery.attempts,
    not_now: delivery.not_now,
    sent_through: delivery.route_label,
    due_at: delivery.due_at,
    held_until: delivery.held_until,
    waits_for: delivery.waits_for,
    sent_at: delivery.sent_at,
    delivered_at: delivery.delivered_at,
    read_at: delivery.read_at,
    bounced_at: delivery.bounced_at,
    marked_as_spam_at: delivery.complained_at,
    created_at: delivery.created_at,
    url: screen(context, `messages/${encodeURIComponent(delivery.id)}`),
    [dataKey]: {
      to_address: delivery.to_address,
      message: whole
        ? delivery.rendered
        : brief(delivery.rendered, 'explain with this message_id'),
      last_error: delivery.last_error,
    },
  }
}

function eventJson(
  context: ToolContext,
  event: EventJson,
  { whole }: { whole: boolean },
) {
  return {
    event_id: event.event_id,
    name: event.name,
    user_id: event.user_id,
    occurred_at: event.occurred_at,
    received_at: event.received_at,
    sample: event.sample,
    /** One sentence for the whole event, `null` when each rule and flow has its own below. */
    what_it_did: wholeEventSentence(event),
    rules: event.sample
      ? []
      : (event.outcomes ?? []).map((outcome) => {
          const ruleId = 'rule_id' in outcome ? outcome.rule_id : null
          const name =
            'flow_id' in outcome
              ? (outcome.flow_name ?? outcome.flow_id)
              : (('rule_name' in outcome ? outcome.rule_name : null) ??
                ruleId ??
                '')
          const delivery = 'delivery' in outcome ? outcome.delivery : null
          return {
            rule_id: ruleId,
            flow_id: 'flow_id' in outcome ? outcome.flow_id : null,
            sentence: outcomeSentence(outcome, name),
            message_id: delivery?.id ?? null,
            message_status: delivery?.status ?? null,
            /** What a flow sent for this event so far, oldest first. */
            ...('flow_id' in outcome
              ? {
                  messages: outcome.deliveries.map(({ id, status }) => ({
                    message_id: id,
                    message_status: status,
                  })),
                }
              : {}),
          }
        }),
    url: screen(
      context,
      `events?event_id=${encodeURIComponent(event.event_id)}`,
    ),
    [dataKey]: {
      properties: whole
        ? event.properties
        : brief(event.properties, 'explain with this event_id'),
    },
  }
}

/** The steps of the setup, and one more subject that is not a step. */
const guideIds = [...stepIds, 'flows'] as const

/** `flows`: whether they are on. */
const setupTools = (flows: boolean): Tool[] => [
  tool({
    name: 'check_setup',
    title: 'Check setup',
    description:
      'Where this product stands: the five steps to a first message with what is done and what to do next, what needs attention, and the last 7 days in numbers. Call it first, and again to check that a step is done.',
    input: z.strictObject({}),
    async run(context) {
      const { env, productId } = context
      const [
        status,
        writeKeys,
        messageEvents,
        messageCaps,
        sensitiveKeys,
        kept,
      ] = await Promise.all([
        productStatus(env, productId, Date.now()),
        listWriteKeys(env, productId),
        readMessageEvents(env, productId),
        listMessageCaps(env, productId),
        readSensitiveKeys(env, productId),
        readRetention(env, productId),
      ])
      const done = (step: string) =>
        status.steps.some((one) => one.id === step && one.done)
      return {
        result: {
          product_id: context.productId,
          product_name: status.product.name,
          app_connected: done('connect_app'),
          channel_connected: done('connect_channel'),
          rule_written: done('write_message'),
          rule_tested: done('test'),
          rule_on: done('turn_on'),
          first_message_sent: status.sending,
          steps: status.steps.map((step) => ({
            step: step.id,
            title: step.title,
            done: step.done,
            detail: maskAnyAddress(step.detail),
            next: step.next && {
              text: maskAnyAddress(step.next.text),
              url: step.next.action
                ? screen(context, step.next.action.path)
                : null,
              rule_id: step.next.rule?.id ?? null,
              flow_id: step.next.flow?.id ?? null,
            },
          })),
          problems: status.problems.map((problem) => ({
            code: problem.code,
            text: maskAnyAddress(problem.text),
            label: problem.action.label,
            url: screen(context, problem.action.path),
          })),
          last_7_days: status.totals,
          /** Where the app's server gets what became of each message, or `null`. A person sets it in Settings. */
          message_events: messageEvents,
          /** The most messages one person gets on each medium, "cap": null without one. A person sets it in Settings. */
          message_caps: messageCaps,
          /** Properties and traits whose value every tool shows as dots. A person sets them in Settings; no tool can. */
          sensitive_keys: sensitiveKeys,
          /** For how many days events and messages are kept. As above. */
          kept_days: { events: kept.event_days, messages: kept.message_days },
          /** The active keys of the app's servers. The keys themselves are stored nowhere. */
          write_keys: writeKeys
            .filter((key) => key.revoked_at === null)
            .map(({ id, revoked_at: _, ...key }) => ({
              write_key_id: id,
              ...key,
            })),
          /** What the agent of this call may do. */
          access: context.access,
          note: dataNote,
        },
      }
    },
  }),
  tool({
    name: 'get_guide',
    title: 'Get the guide for a step',
    description: `How to finish one step of the setup, written for an agent, with this product’s ids and names and how to check that it is done. Without "step" it is the next step that is not done.${flows ? ' "flows" is the format of a flow, with a full example.' : ''}`,
    input: z.strictObject({
      step: z
        .enum(flows ? guideIds : stepIds, {
          error: `Use one of: ${(flows ? guideIds : stepIds).join(', ')}.`,
        })
        .optional()
        .describe('The step to do. Default: the next one that is not done.'),
    }),
    async run(context, input) {
      if (input.step === 'flows') {
        return {
          result: {
            step: 'flows',
            title: 'Build a flow',
            ...(await flowGuide(context)),
            url: screen(context, 'flows'),
          },
        }
      }
      const { steps } = await productStatus(
        context.env,
        context.productId,
        Date.now(),
      )
      const step =
        steps.find((one) => (input.step ? one.id === input.step : !one.done)) ??
        null
      if (!step) {
        return {
          result: {
            step: null,
            done: true,
            guide:
              'Every step is done. Use list_messages and explain to see what goes out and why something did not.',
          },
        }
      }
      const screens: Record<(typeof stepIds)[number], string> = {
        connect_app: 'home',
        connect_channel: 'channels/new',
        write_message: 'rules/new',
        test: 'rules',
        turn_on: 'rules',
      }
      const url = screen(context, step.next?.action?.path ?? screens[step.id])
      const { text, check } = await guideFor(context, step, url)
      return {
        result: {
          step: step.id,
          title: step.title,
          done: step.done,
          guide: text,
          check,
          url,
        },
      }
    },
  }),
]

const channelTools: Tool[] = [
  tool({
    name: 'list_channel_kinds',
    title: 'List channel kinds',
    description:
      'Every kind of channel Catalyst can send through: what a person needs to connect it, the trait that holds a person’s address, and the fields of its messages.',
    input: z.strictObject({ before }),
    list: true,
    async run(_context, input) {
      const page = pageOf(listChannelKinds(), (kind) => kind.kind, input.before)
      return {
        result: { channel_kinds: page.rows, next_before: page.next_before },
      }
    },
  }),
  tool({
    name: 'list_channels',
    title: 'List channels',
    description:
      'The connected channels: kind, whether each works, its pace ("at most" so many messages a minute and in 24 hours, null for no limit), and when a message last went out. Settings and secrets are not in it.',
    input: z.strictObject({ before }),
    list: true,
    async run(context, input) {
      const page = pageOf(
        await listChannels(context.env, context.productId),
        ({ channel }) => channel.id,
        input.before,
      )
      return {
        result: {
          channels: page.rows.map(({ channel, lastSentAt }) => {
            const { id, status_reason, ...rest } = channelSummary(channel)
            return {
              channel_id: id,
              ...rest,
              status_reason: status_reason && maskAnyAddress(status_reason),
              revision: channel.revision,
              last_sent_at: isoTime(lastSentAt),
              url: screen(context, `channels/${encodeURIComponent(id)}/edit`),
            }
          }),
          next_before: page.next_before,
        },
      }
    },
  }),
  tool({
    name: 'list_templates',
    title: 'List a channel’s templates',
    description:
      'The message templates the provider holds for a channel, read from the provider now, with the values each one takes. Only for kinds with "templates": true.',
    input: z.strictObject({
      channel_id: id('the id of a channel'),
      before,
    }),
    ifNotFound: `${channelIds} Only kinds with "templates": true in list_channel_kinds have templates.`,
    async run(context, input) {
      const list = await listTemplates(
        context.env,
        context.productId,
        input.channel_id,
      )
      const page = pageOf(
        list.templates,
        (template) => template.id,
        input.before,
      )
      return {
        result: {
          templates: page.rows,
          next_before: page.next_before,
          /** The provider has more than Catalyst reads. */
          truncated: list.truncated,
          manage_url: list.manage_url,
          problem: list.problem && {
            ...list.problem,
            detail: list.problem.detail && maskAnyAddress(list.problem.detail),
          },
        },
      }
    },
  }),
  tool({
    name: 'get_channel_setup',
    title: 'Get a channel’s callback setup',
    description:
      'What to paste at the provider so it reports what became of messages, like deliveries, bounces, replies and stops: the callback address, the steps and what is missing. Secrets are not in it: a person copies the verify token from the channel’s page, and enters a signing secret there. Only for kinds with "callback": true.',
    input: z.strictObject({ channel_id: id('the id of a channel') }),
    ifNotFound: `${channelIds} Only kinds with "callback": true in list_channel_kinds take updates.`,
    async run(context, input) {
      const { url, uses_token, ...setup } = await channelCallback(
        context.env,
        context.productId,
        input.channel_id,
      )
      return {
        result: {
          channel_id: input.channel_id,
          callback_url: url,
          ...setup,
          ...(uses_token
            ? {
                verify_token:
                  'Not given to agents. The person copies it from the channel’s page.',
              }
            : {}),
          url: screen(
            context,
            `channels/${encodeURIComponent(input.channel_id)}/edit`,
          ),
        },
      }
    },
  }),
]

const ruleTools: Tool[] = [
  tool({
    name: 'list_rules',
    title: 'List rules',
    description:
      'Every rule, oldest first: the event that starts it, its conditions, wait, channel, message, and whether it is on.',
    input: z.strictObject({ before }),
    list: true,
    async run(context, input) {
      const page = pageOf(
        await listRules(context.env, context.productId),
        (rule) => rule.id,
        input.before,
      )
      return {
        result: {
          rules: page.rows.map((rule) => ({
            ...ruleOut(context, rule),
            message: brief(rule.message, 'get_rule with this rule_id'),
          })),
          next_before: page.next_before,
        },
      }
    },
  }),
  tool({
    name: 'get_rule',
    title: 'Get a rule',
    description: 'One rule, whole.',
    input: z.strictObject({ rule_id: id('the id of a rule') }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      // Not `readRule`: one that is a flow now would look as if it were on.
      const row = await requireRule(env, productId, input.rule_id)
      const rule = await withChannel(env, productId, row)
      return { result: { rule: ruleOut(context, rule) } }
    },
  }),
  tool({
    name: 'preview_message',
    title: 'Preview a message',
    description:
      'A message filled in with the latest event of that name and the person it is about. "missing" names the variables with no value and no default. It sends and stores nothing.',
    input: z.strictObject({
      event_name: previewBody.shape.event_name.describe(
        'The event that starts the rule, as in list_event_names.',
      ),
      channel_id: previewBody.shape.channel_id.describe(
        'The channel it goes out on. Its kind says which message fields there are.',
      ),
      message: previewBody.shape.message.describe(
        'The message fields of that kind (messageFields in list_channel_kinds), with {{ }} variables.',
      ),
    }),
    ifNotFound: channelIds,
    async run(context, input) {
      const { env, productId } = context
      // The form says "Choose a channel." here; an agent has to know the id is wrong.
      if (!(await findChannel(env, productId, input.channel_id))) {
        throw notFound('There is no channel with this id.')
      }
      const preview = await previewMessage(env, productId, input)
      if (!preview.event) {
        return {
          result: {
            event: null,
            next_step: `No ${JSON.stringify(input.event_name)} event has been received yet, so there is nothing to fill the message in with. list_event_names has the names that were.`,
          },
        }
      }
      const { properties, ...event } = preview.event
      return {
        people: [event.user_id],
        result: {
          event,
          [dataKey]: {
            fields: preview.fields,
            properties,
            traits: preview.user.traits,
          },
          note: dataNote,
        },
      }
    },
  }),
]

const { transactional: _, ...messageShape } = messageFilters.shape

const whyTools = (transactional: boolean): Tool[] => [
  tool({
    name: 'list_events',
    title: 'List events',
    description:
      'What the app told Catalyst, newest first, 50 a page, and what each event did, rule by rule. Filter by name, by person or by event id.',
    input: z.strictObject({
      ...eventFilters.shape,
      before,
    }),
    list: true,
    ifNotFound: personHelp,
    async run(context, input) {
      const { env, productId } = context
      const page = await listEvents(env, productId, input)
      if (page.events.length === 0 && input.before === undefined) {
        if (input.event_id) {
          throw notFound('There is no event with this id.')
        }
        if (input.user_id) await requirePerson(context, input.user_id)
      }
      return {
        people: page.events.map((event) => event.user_id),
        result: {
          events: page.events.map((event) =>
            eventJson(context, event, { whole: page.events.length === 1 }),
          ),
          next_before: page.next_before,
          note: dataNote,
        },
      }
    },
  }),
  tool({
    name: 'list_event_names',
    title: 'List event names',
    description:
      'Each event name received so far, with the first and last time. "sample": true means it only ever came from the sample button on Home.',
    input: z.strictObject({ before }),
    list: true,
    async run(context, input) {
      const page = pageOf(
        await listEventNames(context.env, context.productId),
        (row) => row.name,
        input.before,
      )
      return {
        result: { event_names: page.rows, next_before: page.next_before },
      }
    },
  }),
  tool({
    name: 'list_messages',
    title: 'List messages',
    description:
      'Messages Catalyst sent, skipped, failed or still has to send, newest first, 50 a page, each with why and what to do. Filter by status, rule or flow, person and time.',
    input: z.strictObject({
      ...messageShape,
      rule_id: messageFilters.shape.rule_id.describe(
        'Only messages of this rule or this flow.',
      ),
      status: messageFilters.shape.status
        .unwrap()
        .options[0].optional()
        .describe('Only messages that stand here.'),
      from: messageFilters.shape.from.describe(
        'Made at or after this time, ISO 8601 with Z or an offset.',
      ),
      to: messageFilters.shape.to.describe('Made before this time.'),
      ...onlyIf(transactional, {
        transactional: z
          .boolean()
          .optional()
          .describe(
            'true: only transactional messages. false: only marketing ones.',
          ),
      }),
      before,
    }),
    list: true,
    ifNotFound: `${ruleIds} ${personHelp}`,
    async run(context, input) {
      const { env, productId } = context
      if (
        input.rule_id &&
        !(await sourceExists(env, productId, input.rule_id))
      ) {
        throw notFound('There is no rule or flow with this id.')
      }
      const page = await listMessages(env, productId, {
        ...input,
        transactional:
          input.transactional === undefined
            ? undefined
            : input.transactional
              ? 'true'
              : 'false',
      })
      if (
        page.deliveries.length === 0 &&
        input.before === undefined &&
        input.user_id
      ) {
        await requirePerson(context, input.user_id)
      }
      return {
        people: page.deliveries.map((delivery) => delivery.user_id),
        result: {
          messages: page.deliveries.map((delivery) =>
            messageJson(context, delivery, { whole: false }),
          ),
          next_before: page.next_before,
          note: dataNote,
        },
      }
    },
  }),
  tool({
    name: 'explain',
    title: 'Explain an event or a message',
    description:
      'Why a message did or did not go out, and the one thing to do about it: the same words as the screen. Takes the id of a message, or of an event for what each rule and flow did with it.',
    input: z.strictObject({
      id: id('an event id or a message id').describe(
        'An event id (event_id) or a message id (message_id).',
      ),
    }),
    ifNotFound:
      'Call list_messages or list_events for the ids. Old events and messages are removed, and this key sees one product only.',
    run: (context, input) => explain(context, input.id),
  }),
]

/** `null` instead of the refusal for an id that is not there. */
async function orNull<T>(reading: Promise<T>): Promise<T | null> {
  try {
    return await reading
  } catch (error) {
    if (error instanceof Refusal && error.code === 'not_found') return null
    throw error
  }
}

async function explain(context: ToolContext, anyId: string) {
  const { env, productId } = context
  const message = await orNull(readMessage(env, productId, anyId))
  if (message) {
    const { delivery, steps } = message
    return {
      people: [delivery.user_id],
      result: {
        kind: 'message',
        ...messageJson(context, delivery, { whole: true }),
        sent_again: isOver(delivery) ? notSentAgainSentence : null,
        steps,
        note: dataNote,
      },
    }
  }
  const event = await orNull(readEvent(env, productId, anyId))
  if (!event) throw notFound('There is no event or message with this id.')
  return {
    people: [event.user_id],
    result: {
      kind: 'event',
      ...eventJson(context, event, { whole: true }),
      next_step: (event.outcomes ?? []).some(
        (outcome) =>
          ('delivery' in outcome && outcome.delivery) ||
          ('deliveries' in outcome && outcome.deliveries.length > 0),
      )
        ? 'Call explain with a message_id above for why that message did or did not go out.'
        : null,
      note: dataNote,
    },
  }
}

const peopleTools: Tool[] = [
  tool({
    name: 'get_person',
    title: 'Get a person',
    description:
      'One person by the user id the app sends, or an old one that was merged into theirs: traits, what they unsubscribed from, whether their address bounced, and their events, messages, steps in flows and unsubscribes together, newest first, 50 a page.',
    input: z.strictObject({
      user_id: userId,
      before,
    }),
    ifNotFound: personHelp,
    async run(context, input) {
      const { env, productId } = context
      const { user_id: userId } = input
      const [person, timeline, inside] = await Promise.all([
        readPerson(env, productId, userId),
        readTimeline(env, productId, userId, input.before),
        previewOn(env, 'flows') ? flowsOfPerson(env, productId, userId) : null,
      ])
      if (!person.profile && timeline.items.length === 0) {
        await requirePerson(context, userId)
      }
      return {
        people: [person.user_id],
        result: {
          user_id: person.user_id,
          /** Ids that were merged into this person. Their events and messages are in the timeline. */
          merged_user_ids: person.merged.user_ids,
          ...(person.merged.moving
            ? {
                merging:
                  'Some events and messages of a merged id are still being moved here. Read again in some minutes.',
              }
            : {}),
          created_at: person.profile?.created_at ?? null,
          updated_at: person.profile?.updated_at ?? null,
          can_unsubscribe_from: person.mediums,
          unsubscribed: person.unsubscribed,
          /** Nothing goes to these until a person allows it. The address is in the traits. */
          bounced: person.bounced.map(({ address: _, ...row }) => row),
          /** Those they are in now, each with the steps they wait at. */
          ...(inside
            ? {
                in_flows: inside.flows.map(({ id, ...flow }) => ({
                  flow_id: id,
                  ...flow,
                })),
              }
            : {}),
          url: screen(context, `people/${encodeURIComponent(person.user_id)}`),
          [dataKey]: { traits: person.profile?.traits ?? null },
          timeline: timeline.items.map((item) =>
            item.type === 'event'
              ? {
                  type: item.type,
                  at: item.at,
                  ...eventJson(context, item.event, { whole: false }),
                }
              : item.type === 'message'
                ? {
                    type: item.type,
                    at: item.at,
                    ...messageJson(context, item.delivery, { whole: false }),
                  }
                : item.type === 'flow'
                  ? {
                      type: item.type,
                      at: item.at,
                      flow_id: item.flow_id,
                      flow_name: item.flow_name,
                      flow_deleted: item.flow_deleted,
                      ...(item.key ? { key: item.key } : {}),
                      sentence: flowMomentSentence(item.moment),
                    }
                  : item,
          ),
          next_before: timeline.next_before,
          note: dataNote,
        },
      }
    },
  }),
]

const toolsWith = (
  flows: boolean,
  transactional: boolean,
  pace: boolean,
): Tool[] => [
  ...setupTools(flows),
  ...channelTools,
  ...ruleTools,
  ...flowReadTools,
  ...whyTools(transactional),
  ...peopleTools,
  ...approvalTools,
  ...buildTools(transactional, pace),
  ...flowTools,
]

/** Made once for each way the parts can be switched. */
const made = new Map<string, Tool[]>()

/** Those of parts that are switched off are not there at all. */
export function toolsOn(env: Pick<Bindings, 'PREVIEW_FEATURES'>): Tool[] {
  const flows = previewOn(env, 'flows')
  const transactional = previewOn(env, 'transactional')
  const pace = previewOn(env, 'channel_pace')
  const key = `${flows} ${transactional} ${pace}`
  const tools =
    made.get(key) ??
    toolsWith(flows, transactional, pace).filter(
      ({ preview }) => !preview || previewOn(env, preview),
    )
  made.set(key, tools)
  return tools
}
