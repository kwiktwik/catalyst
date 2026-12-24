import { eq } from 'drizzle-orm'
import { buildSetupPrompt } from '../agent-prompt'
import { getDb } from '../db/client'
import { products } from '../db/schema'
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
]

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
          '4. After it is connected, call get_channel_setup with its id. If it takes updates from the provider, it returns the address and the steps.',
        ),
        check: 'list_channels shows the channel with "status": "ok".',
      }),
      write_message: async () => {
        const names = await listEventNames(env, productId)
        return {
          text: lines(
            `A rule says which event sends a message, on which channel, and what the message says. ${builds ? 'You create it, and it stays off.' : 'This key can only read, so the person creates the rule.'}`,
            names.length > 0
              ? `Events received so far: ${names
                  .slice(0, 50)
                  .map((one) => JSON.stringify(one.name))
                  .join(', ')}.`
              : 'No event has been received yet.',
            ...templateHelp,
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
          'get_rule returns "enabled": true. After the next event, list_messages shows the message, and explain says why one did not go out.',
      }),
    }
  const flow = step.next?.flow
  if (flow) {
    return {
      text: lines(
        `This step is about the flow ${JSON.stringify(flow.name)}, and a person ${step.id === 'test' ? 'tests it' : 'turns it on'} in its builder: there is no tool for it.`,
        `Give them this link: ${url}`,
        step.id === 'test'
          ? 'Test shows what each step would say to a real person and what would stop it. It sends nothing.'
          : 'From the moment a flow is on, it sends real messages to real people. Only the person can say yes to that.',
      ),
      check: `check_setup shows the step "${step.id}" with "done": true.`,
    }
  }
  return texts[step.id]()
}
