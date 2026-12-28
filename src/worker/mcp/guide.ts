import { eq } from 'drizzle-orm'
import { buildSetupPrompt } from '../agent-prompt'
import { type ChannelAdapter, getChannel } from '../channels'
import { getDb } from '../db/client'
import { products } from '../db/schema'
import type { Flow } from '../flows/definition'
import { limits } from '../limits'
import { previewOn } from '../preview'
import {
  channelSummary,
  listChannelKinds,
  listChannels,
} from '../services/channels'
import { listEventNames } from '../services/events'
import { listRules } from '../services/rules'
import type { SetupStep, StepId } from '../status'
import type { ToolContext } from './tool'

/** What `get_guide` says: how to finish one step of the setup, with this product's own ids and names. */

export async function productName(context: ToolContext): Promise<string> {
  const [row] = await getDb(context.env)
    .select({ name: products.name })
    .from(products)
    .where(eq(products.id, context.productId))
    .limit(1)
  return row?.name ?? ''
}

function lines(...parts: string[]): string {
  return parts.join('\n')
}

const templateHelp = [
  'A message is filled in for each person with {{ }}:',
  '- {{ user.traits.first_name | default: "there" }}: a trait your app sent. Always give a default when it may be missing, or the message is skipped.',
  '- {{ event.properties.order_id }}: a property of the event that started the rule.',
  '- {{ product.name }}, {{ user.id }}, {{ event.name }}.',
  '- {{ unsubscribe_url }}: the person’s own unsubscribe link, on channels that send to a person.',
  'A value that reads •••• is a sensitive one: a person listed it in Settings ("sensitive_keys" in check_setup). It is there, works in conditions and is filled in when the message is sent. Do not look for its value another way, and do not take the dots for the value.',
]

/** When a message may be transactional. Nothing while that part is switched off. */
function kindHelp({ env }: ToolContext, where: string): string[] {
  if (!previewOn(env, 'transactional')) return []
  return [
    `A message is marketing unless it is marked with "transactional": true ${where}. Mark it only when the person did something and waits for exactly this message: an order or booking confirmation, a receipt, a delivery update, a login code, a change to their account. A reminder, an offer, news or "we miss you" is marketing, also when it names an order. When in doubt, leave it marketing, and ask the person.`,
    'An unsubscribe from marketing does not stop a transactional message, and the message cap neither counts nor stops it. It has no unsubscribe link: {{ unsubscribe_url }} in it is refused, and so is a template the provider lists as marketing. The person who approves it sees how many there are.',
  ]
}

/** What else a condition step may ask. Nothing while that part is switched off. */
function askHelp({ env }: ToolContext): string[] {
  if (!previewOn(env, 'message_conditions')) return []
  return [
    'It may also ask what became of a message before it in the same flow: { "message": "<id of its step>", "op": sent, not_sent, delivered, not_delivered, read or not_read }. Everyone who comes to the condition must have passed that message. "not_sent" holds when it was skipped, failed, or has not gone out yet; one that has not gone out yet is then stopped, so nobody gets both. Put a wait between the message and the condition. "delivered" and "read" need a channel whose provider reports them; email reports no "read".',
    'And whether the person can be reached: { "medium": "<medium of a channel kind>", "op": "reachable" } for a marketing message, with "transactional": true for a transactional one. It holds when they have an address there and nothing stops that kind of message.',
    'So a message on a second channel goes to those the first did not reach: message, wait, condition with not_sent, and the second message in "yes".',
  ]
}

/** One run per order. Nothing while that part is switched off. */
function keyHelp({ env }: ToolContext): string[] {
  if (!previewOn(env, 'flow_key')) return []
  return [
    '- "key": one property, like "properties.order_id", when a person can have two orders, bookings or carts at once. They are then inside once for each value, and an exit event or an event a condition asks for counts only with the same value. Every event the flow uses has to carry it: a trigger event without it starts nothing, an exit event without it ends nothing, and "warnings" says so when recent ones lack it. "no_reentry_seconds" then counts for each value by itself. Leave it out for one run per person.',
  ]
}

/** How fast a channel sends. Nothing while that part is switched off. */
function paceHelp({ env }: ToolContext): string[] {
  if (!previewOn(env, 'channel_pace')) return []
  return [
    'If the provider or the plan allows only so many messages a minute or a day, call request_channel_change with "pace" and give the person the link: they save it. Messages over the pace wait, transactional ones first, and list_messages says "waits_for": "pace".',
  ]
}

/** The text for a step, and how to see that it is done. */
export async function guideFor(
  context: ToolContext,
  step: SetupStep,
  /** Where the step is done on the screens. */
  url: string,
): Promise<{ text: string; check: string }> {
  const { env, productId, origin } = context
  /** A key that only reads gets the link to the screen where the person does it. */
  const builds = context.access === 'build'
  const texts: Record<StepId, () => Promise<{ text: string; check: string }>> =
    {
      connect_app: async () => {
        const [name, connected, rules] = await Promise.all([
          productName(context),
          listChannels(env, productId),
          listRules(env, productId),
        ])
        return {
          text: buildSetupPrompt({
            origin,
            productId,
            productName: name,
            channels: connected.map(({ channel }) => channelSummary(channel)),
            channelKinds: listChannelKinds(),
            rules,
          }),
          check:
            'check_setup returns "app_connected": true after the app sent its first real event. list_events shows it.',
        }
      },
      connect_channel: async () => ({
        text: lines(
          'A channel sends messages with the person’s own account at a provider. The person connects it, because it needs a secret and secrets never go through MCP.',
          `1. Ask the person which channel they want. The kinds are: ${listChannelKinds()
            .map((kind) => `${kind.label} (${kind.kind})`)
            .join(', ')}.`,
          '2. Call list_channel_kinds and tell them what that kind needs and where to find it.',
          builds
            ? '3. Call request_channel_connection with the kind and the settings you know, never a secret, and give them the link it returns.'
            : `3. Give them this link: ${url}`,
          '4. After it is connected, call get_channel_setup with its id. If it takes updates from the provider, it returns the address and the steps. With them Catalyst knows what was delivered, and stops sending to an address that bounced for good or marked a message as spam.',
          ...(builds ? paceHelp(context) : []),
        ),
        check: 'list_channels shows the channel with "status": "ok".',
      }),
      write_message: async () => {
        const names = await listEventNames(env, productId)
        return {
          text: lines(
            `A rule says which event sends a message, on which channel, and what the message says. ${builds ? 'You create it, and it stays off.' : 'You can only read, so the person creates the rule.'}`,
            names.length > 0
              ? `Events received so far: ${names
                  .slice(0, 50)
                  .map((one) => JSON.stringify(one.name))
                  .join(', ')}.`
              : 'No event has been received yet.',
            ...templateHelp,
            ...kindHelp(context, 'in create_rule'),
            '1. Write the message for the channel’s message fields (list_channel_kinds has them).',
            '2. Call preview_message to see it filled in with the latest event. It sends and stores nothing.',
            builds
              ? '3. Show the person the text. When they like it, call create_rule.'
              : `3. Give the person the text and this link: ${url}`,
          ),
          check: 'list_rules shows the rule. A new rule is off.',
        }
      },
      test: async () => ({
        text: lines(
          `Test shows what a rule would say to a real person and what would stop it. It sends nothing. ${builds ? 'Call test_rule with the rule’s id, and fix every one of its "stops".' : 'The person runs it on the screen.'}`,
          ...(builds ? [] : [`Give them this link: ${url}`]),
          `${builds ? 'If a field has' : 'Before that, call get_rule and preview_message: a field with'} "missing" values${builds ? ', it' : ''} needs a default or a trait your app does not send yet.`,
        ),
        check:
          'get_rule returns a "tested_at" time. An edit to the rule sets it back to null.',
      }),
      turn_on: async () => ({
        text: lines(
          'From the moment a rule is on, it sends real messages to real people. Only the person can say yes to that.',
          builds
            ? 'Call turn_on_rule with the rule’s id and revision, then stop and show them the approval_url it returns. get_approval says when they decided.'
            : `Give them this link: ${url}`,
        ),
        check:
          'get_rule returns "enabled": true. After the next event, list_messages shows the message, and explain says why one did not go out. To hold its messages for a while, call pause_rule; resume_rule asks the person.',
      }),
    }
  const flow = step.next?.flow
  if (flow) {
    const about = `This step is about the flow ${JSON.stringify(flow.name)}, with the flow_id ${JSON.stringify(flow.id)}.`
    return step.id === 'test'
      ? {
          text: lines(
            about,
            'Test shows what each step would say to a real person and what would stop it. It sends nothing.',
            builds
              ? 'Call test_flow with the flow_id, and fix everything under "stops" and "problems".'
              : `The person runs it on the screen. Give them this link: ${url}`,
          ),
          check:
            'get_flow returns a "tested_at" time. An edit to the flow sets it back to null.',
        }
      : {
          text: lines(
            about,
            'From the moment a flow is on, it sends real messages to real people. Only the person can say yes to that.',
            builds
              ? 'Call publish_flow with the flow_id and its revision, then stop and show them the approval_url it returns. get_approval says when they decided.'
              : `Give them this link: ${url}`,
          ),
          check: 'get_flow returns "status": "on".',
        }
  }
  return texts[step.id]()
}

/** A message for the example: what this kind asks for, or its first field when it asks for nothing. */
function exampleMessage(
  { messageFields }: ChannelAdapter,
  text: string,
): Record<string, unknown> {
  const required = messageFields.filter((field) => field.required)
  const shown = required.length > 0 ? required : messageFields.slice(0, 1)
  return Object.fromEntries(
    shown.map((field) => {
      const value =
        field.templated === undefined
          ? `<${field.label}, from list_templates>`
          : field.templated === 'html'
            ? `<p>${text}</p>`
            : text
      return [field.key, field.type === 'list' ? [value] : value]
    }),
  )
}

/** The cart reminder, on the product's first channel. */
async function exampleFlow({ env, productId }: ToolContext): Promise<Flow> {
  const channel = (await listChannels(env, productId))
    .map((one) => one.channel)
    .find(({ kind }) => getChannel(kind) !== null)
  const adapter = channel && getChannel(channel.kind)
  const message = (id: string, text: string) => ({
    id,
    type: 'message' as const,
    channel_id: channel?.id ?? '<channel_id, from list_channels>',
    message: adapter ? exampleMessage(adapter, text) : {},
  })
  return {
    trigger: {
      event: 'cart_abandoned',
      conditions: [{ path: 'properties.total', op: 'gt', value: 0 }],
    },
    entry: 'once_at_a_time',
    exit_events: ['order_paid'],
    steps: [
      { id: 'wait_1_hour', type: 'wait', seconds: 3600 },
      message(
        'first_reminder',
        'Hi {{ user.traits.first_name | default: "there" }}, your cart is still waiting for you.',
      ),
      { id: 'wait_1_day', type: 'wait', seconds: 86_400 },
      {
        id: 'came_back',
        type: 'condition',
        all: [{ event: 'cart_opened', op: 'happened' }],
        yes: [{ id: 'leave', type: 'end' }],
        no: [
          message(
            'last_reminder',
            'Your cart is still here, {{ user.traits.first_name | default: "there" }}. This is the last reminder.',
          ),
        ],
      },
    ],
  }
}

/** The format of a flow's definition, with one full example. */
export async function flowGuide(
  context: ToolContext,
): Promise<{ guide: string; check: string }> {
  const builds = context.access === 'build'
  const days = limits.pathWaitSeconds / 86_400
  return {
    guide: lines(
      'A flow is a series of messages that one event starts for one person, with waits and conditions between them. For one message after one event a rule is enough: get_guide with {"step": "write_message"}.',
      '',
      'The definition is one JSON object:',
      `- "trigger": { "event", "conditions" }. The event that starts the flow, and up to ${limits.conditionsPerRule} conditions that must all hold. Leave conditions empty to take every one.`,
      '- "entry": "once_at_a_time" takes nobody in who is inside already. "every_time" starts again for each event.',
      `- "exit_events": up to ${limits.exitEventsPerFlow} event names. When the person sends one, they leave at once and get nothing more. Use it for what the messages want them to do.`,
      `- "no_reentry_seconds": ${limits.noReentrySeconds.min} to ${limits.noReentrySeconds.max}. Someone who entered cannot enter again for so long, counted from when they came in, however that ended. Use it so one person does not get the same messages twice in a day. Leave it out to take them again at once.`,
      ...keyHelp(context),
      '- "not_counted": true for a flow whose messages neither count for the message cap of the product nor are stopped by it, like an order update. Leave it out otherwise. check_setup has the caps.',
      `- "holdout_percent": ${limits.holdoutPercent.min} to ${limits.holdoutPercent.max}. So many of a hundred people who would enter are held out: they get nothing from the flow, so the others can be compared with them. A person is always on the same side, and a higher percent keeps everyone who was held out. Leave it out to hold out nobody. A flow with a transactional message cannot have it.`,
      `- "goal": { "event", "days" }, ${limits.goalDays.min} to ${limits.goalDays.max} days. The event the flow is there for. list_flow_people then says how many did it within those days, of the people who entered and of those held out. It changes nothing in who gets what. Leave it out for no count.`,
      `- "steps": up to ${limits.stepsPerFlow} in all, done in order. Each has an "id" of your own, different from all others in the flow, and a "type":`,
      `  - "wait": "seconds", 1 or more. All waits on one way through add up to at most ${days} days.`,
      '  - "message": "channel_id" from list_channels, and "message" with the messageFields of that channel’s kind (list_channel_kinds). For a kind with templates, list_templates has them. For a kind with "saysNotNow", "retry_hours" like [3, 6, 12] tries again that many hours after the first try when the provider says "not now for this person". "send_hours" like { "from": "09:00", "to": "21:00", "time_zone": "Asia/Kolkata" } makes a message that falls due outside them wait until they open; "to" before "from" goes over midnight. Add "time_zone_trait" like "traits.time_zone" to read the hours in the time zone that trait of the person holds, an IANA name; a person without one gets "time_zone". The next wait counts from then.',
      `  - "condition": "all" is a list of 1 to ${limits.conditionsPerRule}. When all hold the person takes the steps in "yes", else those in "no"; either may be empty. After it they go on with the next step. Conditions go at most ${limits.conditionLevelsPerFlow} levels deep.`,
      '  - "end": the person leaves here.',
      '',
      'A condition looks at a value: { "path": "properties.total" or "traits.plan", "op": eq, neq, gt, gte, lt, lte, contains, exists or not_exists, "value" }. Inside a condition step it may also ask what the person did since they came in: { "event", "op": "happened" or "not_happened" }.',
      ...askHelp(context),
      '',
      ...templateHelp.map((line) => line.replace('the rule', 'the flow')),
      ...kindHelp(context, 'on its step'),
      '',
      'A full example, a cart reminder. Use event names from list_event_names, or ones this app will really send:',
      JSON.stringify(await exampleFlow(context), null, 2),
      '',
      ...(builds
        ? [
            '1. create_flow with a name and the definition. It is a draft and sends nothing. The answer lists every problem at once, with the step and how to fix it.',
            '2. Correct them all with one update_flow. Send the whole definition and the revision you read.',
            '3. test_flow shows what each step would say for a real event, and what would stop it. Show the person the messages.',
            '4. publish_flow answers with a link. Stop there and show it to the person: only they can turn a flow on.',
          ]
        : [
            'You can only read. The person writes the flow on the screen, or gives you Build access.',
          ]),
    ),
    check:
      'get_flow returns the flow with an empty "problems" list. After a person approved publish_flow, its "status" is "on". To hold its messages for a while, call pause_flow; resume_flow asks the person.',
  }
}
