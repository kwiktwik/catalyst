import { z } from 'zod'
import { usersWithAddress } from '../addresses'
import { type ChannelAdapter, getChannel } from '../channels'
import { limits } from '../limits'
import { type ApprovalJson, readApproval } from '../services/approvals'
import { changedRefusal } from '../services/changes'
import {
  channelEditBody,
  channelTestBody,
  checkTestSend,
  newChannelBody,
  requireChannel,
  updateChannel,
} from '../services/channel-writes'
import {
  adapterOf,
  type ChannelRow,
  channelSummary,
} from '../services/channels'
import { listEvents } from '../services/events'
import { previewMerge } from '../services/merge-people'
import {
  checkMedium,
  reachQuery,
  readPerson,
  setSubscription,
} from '../services/people'
import { invalid, notFound } from '../services/refusal'
import {
  createRule,
  newRuleBody,
  pauseRule,
  planRuleEdit,
  requireRule,
  ruleEditBody,
  testRule,
  updateRule,
} from '../services/rule-writes'
import { withChannel } from '../services/rules'
import { listWriteKeys, newWriteKeyBody } from '../services/write-keys'
import { dataKey, maskAnyAddress } from './redact'
import {
  actorOf,
  approvalUrl,
  ask,
  channelIds,
  fixJson,
  id,
  personHelp,
  requestIdOf,
  requirePerson,
  revision,
  ruleIds,
  ruleOut,
  screen,
  userId,
} from './shared'
import { dataNote, type Tool, type ToolContext, tool } from './tool'

/**
 * The tools that change something (docs/MCP.md). Those that reach nobody run at
 * once with a Build key. The others only store what the agent asks for: a
 * person approves it on a page, and no tool here can do that.
 */

/** A link a person opens to do what no agent may. */
function link(url: string, nextStep: string) {
  return { result: { status: 'needs_person', url, next_step: nextStep } }
}

function channelOut(context: ToolContext, row: ChannelRow) {
  const { id: channelId, status_reason, ...rest } = channelSummary(row)
  return {
    channel_id: channelId,
    ...rest,
    status_reason: status_reason && maskAnyAddress(status_reason),
    revision: row.revision,
    url: screen(context, `channels/${encodeURIComponent(channelId)}/edit`),
  }
}

const setupTools: Tool[] = [
  tool({
    name: 'request_write_key',
    title: 'Ask for a write key',
    access: 'build',
    description:
      'A link where the person creates a write key for this app’s server. The key is shown to them once and never to you: they put it in the server’s environment.',
    input: z.strictObject({
      name: newWriteKeyBody.shape.name.describe(
        'What the key is for, like "Production server".',
      ),
    }),
    async run(context, input) {
      const query = new URLSearchParams({ name: input.name })
      return link(
        screen(context, `settings/keys/new?${query}`),
        `Show the person this link. They create the key there and put it in the server’s environment as CATALYST_WRITE_KEY. Never ask them to paste it to you. Then have the server call GET ${context.origin}/v1/ping with it: 200 means it works.`,
      )
    },
  }),
  tool({
    name: 'revoke_write_key',
    title: 'Revoke a write key',
    access: 'build',
    asks: true,
    description:
      'Stops a write key of this app’s servers. check_setup lists the active ones.',
    input: z.strictObject({ write_key_id: id('the id of a write key') }),
    ifNotFound: 'Call check_setup for the ids of the active write keys.',
    async run(context, input) {
      const keys = await listWriteKeys(context.env, context.productId)
      const key = keys.find((one) => one.id === input.write_key_id)
      if (!key) throw notFound('There is no key with this id.')
      if (key.revoked_at !== null) {
        return {
          result: {
            status: 'done',
            write_key_id: key.id,
            revoked_at: key.revoked_at,
          },
        }
      }
      return ask(context, {
        action: 'revoke_write_key',
        target: { id: key.id, name: key.name },
      })
    },
  }),
]

/**
 * What a link fills in on a channel's form. The form is the person's: it takes
 * these as a start and nothing is stored. A secret is refused, so none ends up
 * in a link, a log or an agent's context.
 */
function formQuery(
  adapter: ChannelAdapter,
  {
    name,
    config = {},
    pace = {},
  }: {
    name?: string
    config?: Record<string, unknown>
    pace?: Record<string, number | null>
  },
): string {
  const query = new URLSearchParams()
  if (name !== undefined) query.set('name', name)
  for (const [key, value] of Object.entries(config)) {
    const field = adapter.configFields.find((one) => one.key === key)
    if (!field) {
      throw invalid(
        `config.${key}`,
        `${adapter.label} has no setting ${JSON.stringify(key)}. It has: ${adapter.configFields.map((one) => one.key).join(', ')}.`,
      )
    }
    if (field.type === 'secret') {
      throw invalid(
        `config.${key}`,
        `${field.label} is a secret. Leave it out: the person types it on the form.`,
      )
    }
    const text =
      field.type === 'list' && Array.isArray(value) ? value.join('\n') : value
    if (typeof text !== 'string' || text.length > limits.channelFieldChars) {
      throw invalid(
        `config.${key}`,
        `${field.label} must be text of at most ${limits.channelFieldChars} characters.`,
      )
    }
    query.set(`config.${key}`, text)
  }
  for (const [key, value] of Object.entries(pace)) {
    query.set(`pace.${key}`, value === null ? '' : String(value))
  }
  const text = query.toString()
  return text ? `?${text}` : ''
}

const configInput = newChannelBody.shape.config
  .optional()
  .describe(
    'The settings you know, by the "key" of configFields in list_channel_kinds. Never a field of type "secret".',
  )

const { per_minute: perMinute, per_day: perDay } =
  channelEditBody.shape.pace.unwrap().shape

const channelTools = (pace: boolean): Tool[] => [
  tool({
    name: 'rename_channel',
    title: 'Rename a channel',
    access: 'build',
    description: 'Changes the name of a channel, and nothing else.',
    input: z.strictObject({
      channel_id: id('the id of a channel'),
      name: newChannelBody.shape.name,
      revision,
    }),
    ifNotFound: channelIds,
    async run(context, input) {
      const { env, productId } = context
      await updateChannel(env, productId, actorOf(context), input.channel_id, {
        name: input.name,
        revision: input.revision,
      })
      const row = await requireChannel(env, productId, input.channel_id)
      return { result: { status: 'done', channel: channelOut(context, row) } }
    },
  }),
  tool({
    name: 'request_channel_connection',
    title: 'Ask to connect a channel',
    access: 'build',
    description:
      'A link to the connect form of one channel kind, with what you know filled in. The person types the secrets there and connects it.',
    input: z.strictObject({
      kind: newChannelBody.shape.kind.describe(
        'The "kind" of one of list_channel_kinds.',
      ),
      name: newChannelBody.shape.name.optional(),
      config: configInput,
    }),
    async run(context, input) {
      const adapter = getChannel(input.kind)
      if (!adapter) {
        throw invalid('kind', 'There is no channel kind with this name.')
      }
      return link(
        screen(
          context,
          `channels/new/${encodeURIComponent(adapter.kind)}${formQuery(adapter, input)}`,
        ),
        'Show the person this link and tell them what the kind needs (setup in list_channel_kinds). When they say it is connected, list_channels shows it with "status": "ok".',
      )
    },
  }),
  tool({
    name: 'request_channel_change',
    title: 'Ask to change a channel',
    access: 'build',
    description:
      'A link to a channel’s settings with your changes filled in. The person looks at them and saves. New settings can send real messages somewhere else, so no agent saves them.',
    input: z.strictObject({
      channel_id: id('the id of a channel'),
      name: newChannelBody.shape.name.optional(),
      config: configInput,
      ...onlyIf(pace, {
        pace: z
          .strictObject({
            per_minute: perMinute
              .optional()
              .describe(
                'The most messages in one minute. null: no such limit.',
              ),
            per_day: perDay
              .optional()
              .describe('The most messages in 24 hours. null: no such limit.'),
          })
          .optional()
          .describe(
            `How fast the channel may send. Messages over it wait, transactional ones first; one that waited ${limits.pace.waitMs / 3_600_000} hours is skipped as held_too_long. What you leave out stays.`,
          ),
      }),
    }),
    ifNotFound: channelIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireChannel(env, productId, input.channel_id)
      return link(
        screen(
          context,
          `channels/${encodeURIComponent(row.id)}/edit${formQuery(adapterOf(row), input)}`,
        ),
        'Show the person this link. Nothing is changed until they save. Then list_channels shows a higher "revision".',
      )
    },
  }),
  tool({
    name: 'send_test_message',
    title: 'Send a test message',
    access: 'build',
    asks: true,
    description:
      'Sends one real message through a channel, to an address the person knows, with a sample event and user. It is not on Messages.',
    input: z.strictObject({
      channel_id: id('the id of a channel'),
      to: channelTestBody.shape.to.describe(
        'The address to send to, for a kind with a "recipientTrait". Use the person’s own, never a customer’s.',
      ),
      message: channelTestBody.shape.message.describe(
        'The message fields of that kind (messageFields in list_channel_kinds), as they should read. {{ }} is not filled in.',
      ),
    }),
    ifNotFound: channelIds,
    async run(context, input) {
      const { env, productId } = context
      const { row, adapter, message, to } = await checkTestSend(
        env,
        productId,
        input.channel_id,
        input,
      )
      // Whoever has this address: deleting them removes it from the request too.
      const [person] = to
        ? await usersWithAddress(env, productId, adapter, to)
        : []
      return ask(context, {
        action: 'send_test_message',
        target: { id: row.id, name: row.name, revision: row.revision },
        userId: person,
        input: { ...(to ? { to } : {}), message },
      })
    },
  }),
  tool({
    name: 'remove_channel',
    title: 'Remove a channel',
    access: 'build',
    asks: true,
    description:
      'Removes a channel. Rules that send through it stop sending until they get another one.',
    input: z.strictObject({ channel_id: id('the id of a channel'), revision }),
    ifNotFound: channelIds,
    async run(context, input) {
      const row = await requireChannel(
        context.env,
        context.productId,
        input.channel_id,
      )
      if (row.revision !== input.revision) {
        throw await changedRefusal(context.env, 'channel', row)
      }
      return ask(context, {
        action: 'remove_channel',
        target: { id: row.id, name: row.name, revision: row.revision },
      })
    },
  }),
]

const ruleFields = {
  name: 'A short label for the screens.',
  event_name: 'The event that starts the rule, as the app sends it.',
  conditions:
    'All must hold. Each is { "path", "op", "value" }: path starts with properties. or traits., op is one of eq, neq, gt, gte, lt, lte, contains, exists, not_exists.',
  wait_seconds: 'How long after the event it sends: 0 to 2592000 (30 days).',
  unless_event:
    'An event name. If the same person sends it before the wait ends, nothing is sent. null for none.',
  channel_id: 'The channel it sends through.',
  message:
    'The message fields of the channel’s kind (messageFields in list_channel_kinds), with {{ }} variables. preview_message shows the result.',
  retry_hours: `Only for a kind with "saysNotNow" in list_channel_kinds. Hours after the first try at which the message is tried again when the provider says "not now for this person", like [3, 6, 12]: up to ${limits.retryHours.steps} whole numbers, at most ${limits.retryHours.max}. null for no such tries.`,
  transactional:
    'true: only an unsubscribe from everything stops it, the message cap does not count it, and it has no unsubscribe link. Only for a message the person waits for, like an order confirmation: get_guide with {"step": "write_message"} says when. Default: false, a marketing message.',
}

/** The fields of a part that may be switched off: there only while it is on. */
export function onlyIf<T extends z.ZodRawShape>(on: boolean, shape: T): T {
  return on ? shape : ({} as T)
}

const editFields = {
  name: ruleEditBody.shape.name.describe(ruleFields.name),
  event_name: ruleEditBody.shape.event_name.describe(ruleFields.event_name),
  conditions: ruleEditBody.shape.conditions.describe(ruleFields.conditions),
  wait_seconds: ruleEditBody.shape.wait_seconds.describe(
    ruleFields.wait_seconds,
  ),
  unless_event: ruleEditBody.shape.unless_event.describe(
    ruleFields.unless_event,
  ),
  channel_id: ruleEditBody.shape.channel_id.describe(ruleFields.channel_id),
  message: ruleEditBody.shape.message.describe(
    `${ruleFields.message} It replaces the whole message.`,
  ),
  retry_hours: ruleEditBody.shape.retry_hours.describe(ruleFields.retry_hours),
}

const ruleTools = (transactional: boolean): Tool[] => [
  tool({
    name: 'create_rule',
    title: 'Create a rule',
    access: 'build',
    description:
      'Creates a rule that is off, so it sends nothing. After it: test_rule, then turn_on_rule.',
    input: z.strictObject({
      request_id: requestIdOf('rule', 'welcome-1'),
      name: newRuleBody.shape.name.describe(ruleFields.name),
      event_name: newRuleBody.shape.event_name.describe(ruleFields.event_name),
      conditions: newRuleBody.shape.conditions.describe(ruleFields.conditions),
      wait_seconds: newRuleBody.shape.wait_seconds.describe(
        ruleFields.wait_seconds,
      ),
      unless_event: newRuleBody.shape.unless_event.describe(
        ruleFields.unless_event,
      ),
      channel_id: newRuleBody.shape.channel_id.describe(ruleFields.channel_id),
      message: newRuleBody.shape.message.describe(ruleFields.message),
      retry_hours: newRuleBody.shape.retry_hours.describe(
        ruleFields.retry_hours,
      ),
      ...onlyIf(transactional, {
        transactional: ruleEditBody.shape.transactional.describe(
          ruleFields.transactional,
        ),
      }),
    }),
    async run(context, { request_id, ...body }) {
      const { rule, warning } = await createRule(
        context.env,
        context.productId,
        actorOf(context),
        { ...body, transactional: body.transactional ?? false, enabled: false },
        request_id,
      )
      return {
        result: {
          status: 'done',
          rule: ruleOut(context, rule),
          warning,
          next_step:
            'Call test_rule to see what it would say and what would stop it.',
        },
      }
    },
  }),
  tool({
    name: 'update_rule',
    title: 'Change a rule',
    access: 'build',
    asks: true,
    description:
      'Changes the fields you send and keeps the others. A rule that is off is changed at once. For one that is on, a person approves it first.',
    input: z.strictObject({
      rule_id: id('the id of a rule'),
      revision,
      ...editFields,
      ...onlyIf(transactional, {
        transactional: ruleEditBody.shape.transactional.describe(
          ruleFields.transactional,
        ),
      }),
    }),
    ifNotFound: ruleIds,
    async run(context, { rule_id, ...edit }) {
      const { env, productId } = context
      const plan = await planRuleEdit(env, productId, rule_id, edit)
      const { row } = plan
      if (row.enabled && plan.fields.length > 0) {
        const { revision: read, ...input } = edit
        return ask(context, {
          action: 'update_rule',
          target: { id: row.id, name: row.name, revision: read },
          input,
        })
      }
      // The revision is in the write too: a rule turned on meanwhile is not changed.
      const { rule, warning } = await updateRule(
        env,
        productId,
        actorOf(context),
        rule_id,
        edit,
      )
      return {
        result: { status: 'done', rule: ruleOut(context, rule), warning },
      }
    },
  }),
  tool({
    name: 'test_rule',
    title: 'Test a rule',
    access: 'build',
    description:
      'What the saved rule would say for one event that arrived, and everything that would stop it. It sends nothing and stores only that the rule was tested.',
    input: z.strictObject({
      rule_id: id('the id of a rule'),
      event_id: id('the id of an event')
        .optional()
        .describe('An event of the rule’s name. Default: the latest one.'),
    }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireRule(env, productId, input.rule_id)
      let eventId = input.event_id
      if (eventId === undefined) {
        const latest = await listEvents(env, productId, { name: row.eventName })
        eventId = latest.events[0]?.event_id
      }
      if (eventId === undefined) {
        throw invalid(
          'event_id',
          `No ${row.eventName} event has arrived yet, so there is nothing to test with. The app has to send one first.`,
        )
      }
      const tried = await testRule(env, productId, row.id, eventId)
      const { properties, ...event } = tried.event
      return {
        people: [event.user_id],
        result: {
          status: 'done',
          rule_id: row.id,
          would_send: tried.stops.length === 0,
          stops: tried.stops.map((stop) => ({
            code: stop.code,
            sentence: stop.sentence,
            fix: fixJson(context, stop.fix, {
              rule_id: row.id,
              channel_id: row.channelId,
              user_id: event.user_id,
            }),
          })),
          ...(tried.note === null ? {} : { still_sends: tried.note }),
          event,
          tested_at: tried.tested_at,
          [dataKey]: {
            fields: tried.fields,
            properties,
            traits: tried.user.traits,
          },
          note: dataNote,
        },
      }
    },
  }),
  tool({
    name: 'turn_on_rule',
    title: 'Turn on a rule',
    access: 'build',
    asks: true,
    description:
      'From then on the rule sends real messages to real people. Call test_rule first.',
    input: z.strictObject({ rule_id: id('the id of a rule'), revision }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      const { row } = await planRuleEdit(env, productId, input.rule_id, {
        enabled: true,
        revision: input.revision,
      })
      if (row.enabled) {
        const rule = await withChannel(env, productId, row)
        return { result: { status: 'done', rule: ruleOut(context, rule) } }
      }
      return ask(context, {
        action: 'turn_on_rule',
        target: { id: row.id, name: row.name, revision: row.revision },
      })
    },
  }),
  tool({
    name: 'pause_rule',
    title: 'Pause a rule',
    access: 'build',
    description:
      'Holds the messages of a rule that is on, at once and whatever its revision. Events still start it and waits still run; nothing is sent and nothing is skipped until it is resumed. Then what is more than 24 hours late is skipped as held_too_long. To stop it for good, call turn_off_rule.',
    input: z.strictObject({ rule_id: id('the id of a rule') }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      const actor = actorOf(context)
      const rule = await pauseRule(env, productId, actor, input.rule_id, true)
      return { result: { status: 'done', rule: ruleOut(context, rule) } }
    },
  }),
  tool({
    name: 'resume_rule',
    title: 'Resume a rule',
    access: 'build',
    asks: true,
    description:
      'Lets a paused rule go on ("paused_at" in get_rule): what it held goes out, except what is more than 24 hours late by then.',
    input: z.strictObject({ rule_id: id('the id of a rule'), revision }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireRule(env, productId, input.rule_id)
      if (row.revision !== input.revision) {
        throw await changedRefusal(env, 'rule', row)
      }
      if (row.pausedAt === null) {
        const rule = await withChannel(env, productId, row)
        return { result: { status: 'done', rule: ruleOut(context, rule) } }
      }
      return ask(context, {
        action: 'resume_rule',
        target: { id: row.id, name: row.name, revision: row.revision },
      })
    },
  }),
  tool({
    name: 'turn_off_rule',
    title: 'Turn off a rule',
    access: 'build',
    description:
      'Stops a rule at once, whatever its revision. Messages it has not sent yet are skipped.',
    input: z.strictObject({ rule_id: id('the id of a rule') }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { rule } = await updateRule(
        context.env,
        context.productId,
        actorOf(context),
        input.rule_id,
        { enabled: false },
      )
      return { result: { status: 'done', rule: ruleOut(context, rule) } }
    },
  }),
  tool({
    name: 'delete_rule',
    title: 'Delete a rule',
    access: 'build',
    asks: true,
    description:
      'Deletes a rule. Messages it has not sent yet are skipped. To only stop it, call turn_off_rule.',
    input: z.strictObject({ rule_id: id('the id of a rule'), revision }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireRule(env, productId, input.rule_id)
      if (row.revision !== input.revision) {
        throw await changedRefusal(env, 'rule', row)
      }
      return ask(context, {
        action: 'delete_rule',
        target: { id: row.id, name: row.name, revision: row.revision },
      })
    },
  }),
]

const medium = z
  .string({ error: 'Send the medium.' })
  .describe('One of "can_unsubscribe_from" in get_person.')

const peopleTools = (transactional: boolean): Tool[] => [
  tool({
    name: 'unsubscribe_person',
    title: 'Unsubscribe a person',
    access: 'build',
    description: `The person gets no more messages on this medium${transactional ? ', except transactional ones unless "reach" is "everything"' : ''}. Taking it back needs a person’s approval.`,
    input: z.strictObject({
      user_id: userId,
      medium,
      ...onlyIf(transactional, {
        reach: reachQuery.shape.reach.describe(
          '"marketing" (default): transactional messages, like an order confirmation, still go out. "everything": none does. Use it only when the person asked for no messages at all.',
        ),
      }),
    }),
    ifNotFound: personHelp,
    async run(context, input) {
      const { env, productId } = context
      checkMedium(input.medium)
      await requirePerson(context, input.user_id)
      await setSubscription(
        env,
        productId,
        actorOf(context),
        {
          userId: input.user_id,
          medium: input.medium,
          reach: input.reach,
        },
        'unsubscribed',
      )
      const { unsubscribed } = await readPerson(env, productId, input.user_id)
      return {
        people: [input.user_id],
        result: { status: 'done', user_id: input.user_id, unsubscribed },
      }
    },
  }),
  tool({
    name: 'resubscribe_person',
    title: 'Resubscribe a person',
    access: 'build',
    asks: true,
    description:
      'The person gets messages on this medium again. Only when they asked for it themselves. An address that bounced stays stopped: with "bounced_address": true this asks to allow that address again instead, only when the person says it works now.',
    input: z.strictObject({
      user_id: userId,
      medium,
      bounced_address: z
        .boolean()
        .optional()
        .describe(
          'true: allow the address of this person again after it bounced ("bounced" in get_person). It does not resubscribe them.',
        ),
    }),
    ifNotFound: personHelp,
    async run(context, input) {
      const { env, productId } = context
      checkMedium(input.medium)
      await requirePerson(context, input.user_id)
      const person = await readPerson(env, productId, input.user_id)
      const { unsubscribed } = person
      const isOn = (row: { medium: string }) => row.medium === input.medium
      const bounced = person.bounced.some(isOn)
      if (!(input.bounced_address ? bounced : unsubscribed.some(isOn))) {
        return {
          people: [input.user_id],
          result: {
            status: 'done',
            user_id: input.user_id,
            unsubscribed,
            ...(bounced
              ? {
                  next_step:
                    'They are subscribed, but their address bounced, so nothing goes to it. If the person says it works now, call resubscribe_person again with "bounced_address": true. A new address needs nothing: the app sends it with identify.',
                }
              : {}),
          },
        }
      }
      if (input.bounced_address) {
        return ask(context, {
          action: 'allow_address',
          userId: input.user_id,
          input: { medium: input.medium },
        })
      }
      return ask(context, {
        action: 'resubscribe_person',
        userId: input.user_id,
        input: { medium: input.medium },
      })
    },
  }),
  tool({
    name: 'delete_person',
    title: 'Delete a person',
    access: 'build',
    asks: true,
    description:
      'Removes a person’s traits, events and messages for good. That they unsubscribed is kept.',
    input: z.strictObject({ user_id: userId }),
    ifNotFound: personHelp,
    async run(context, input) {
      await requirePerson(context, input.user_id)
      return ask(context, { action: 'delete_person', userId: input.user_id })
    },
  }),
  tool({
    name: 'merge_people',
    title: 'Merge two people',
    access: 'build',
    asks: true,
    description:
      'Two user ids are one human, like a guest who made an account: "user_id" becomes part of "into_user_id", for good. The traits, events, messages, places in flows and unsubscribes go there, and later events with the old id too. Where both have a trait, that of "into_user_id" stays. Only when it is sure: a shared phone or email is no proof.',
    input: z.strictObject({
      user_id: userId.describe('The old id, which ends.'),
      into_user_id: userId.describe('The id that stays.'),
    }),
    ifNotFound: personHelp,
    async run(context, input) {
      const { env, productId } = context
      const pair = { from: input.user_id, into: input.into_user_id }
      // Refuses what a person could not approve either.
      const { into_user_id } = await previewMerge(env, productId, pair)
      const asked = await ask(context, {
        action: 'merge_people',
        userId: input.user_id,
        input: { into_user_id },
      })
      return { ...asked, people: [input.user_id, into_user_id] }
    },
  }),
]

function approvalOut(context: ToolContext, approval: ApprovalJson) {
  return {
    approval_id: approval.id,
    status: approval.status,
    // A provider's own words may be in it when it failed.
    sentence:
      approval.status === 'failed'
        ? maskAnyAddress(approval.sentence)
        : approval.sentence,
    asks_to: approval.ask,
    // When it failed this holds the same words, unmasked.
    result: approval.status === 'done' ? approval.result : null,
    expires_at: approval.expires_at,
    decided_at: approval.decided_at,
    approval_url: approvalUrl(context, approval.id),
  }
}

/** Any key may read how a request ended. No tool decides one. */
export const approvalTools: Tool[] = [
  tool({
    name: 'get_approval',
    title: 'Get an approval',
    description:
      'Whether a person approved what you asked for, and how it ended. "pending": still waiting. "done": Catalyst did it. "failed", "rejected", "expired" and "changed": it was not done, and "sentence" says why.',
    input: z.strictObject({ approval_id: id('the id of an approval') }),
    ifNotFound:
      'Use the approval_id a tool answered with "needs_approval". Old ones are removed.',
    async run(context, input) {
      const approval = await readApproval(
        context.env,
        context.productId,
        input.approval_id,
      )
      return {
        people: approval.user_id ? [approval.user_id] : [],
        result: approvalOut(context, approval),
      }
    },
  }),
]

export const buildTools = (transactional: boolean, pace: boolean): Tool[] => [
  ...setupTools,
  ...channelTools(pace),
  ...ruleTools(transactional),
  ...peopleTools(transactional),
]
