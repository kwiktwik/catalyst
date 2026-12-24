import type { InferResponseType } from 'hono/client'
import { useSyncExternalStore } from 'react'
import { buildFlowPrompt } from '../../worker/agent-prompt'
import { flowPlace } from '../../worker/explain'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { conditionText, durationLabel } from '../../worker/flows/words'
import { flowTask } from '../agent-block'
import { api, live, unwrap } from '../api'
import type { Message } from '../message-editor'
import type { Channel, Kind } from '../rules/model'
import type { Tone } from '../ui'
import { allSteps, newStepId } from './tree'

/** What the flow screens share: the shapes, the requests, and a flow in words. */

export type Flow = {
  id: string
  name: string
  status: 'draft' | 'on' | 'finishing' | 'off'
  live_version: number | null
  unpublished_changes: boolean
  people_inside: number
  /** The rule it was made from. */
  replaces: {
    id: string
    name: string
    /** The flow took over, and the rule starts nothing any more. */
    retired: boolean
    messages_waiting: number
  } | null
  draft: FlowDraft
  /** Sent back with an edit, so an edit made meanwhile is not lost. */
  revision: number
}

export type Problem = { step_id: string | null; field: string; message: string }

/** `/flows`, or with a flow's id (or `new`) that page. */
export function flowPath(productId: string, flowId?: string): string {
  const list = `/products/${productId}/flows`
  return flowId ? `${list}/${encodeURIComponent(flowId)}` : list
}

/** The builder of a flow, on who is at which step. */
export function flowPeoplePath(productId: string, flowId: string): string {
  return `${flowPath(productId, flowId)}?view=people`
}

/** What the rule before this flow still has to send; it stops and finishes with the people inside. */
export function ruleMessages({ replaces }: Pick<Flow, 'replaces'>): number {
  return replaces?.retired ? replaces.messages_waiting : 0
}

/** The builder of a flow, with that step open. */
export function flowStepPath(
  productId: string,
  flowId: string,
  stepId: string | null,
): string {
  return `/products/${productId}/${flowPlace(flowId, stepId)}`
}

export function flowsKey(productId: string) {
  return ['flows', productId] as const
}

export function flowsQuery(productId: string) {
  return {
    queryKey: flowsKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].flows.$get({ param: { id: productId } })),
  }
}

export type ListedFlow = InferResponseType<
  (typeof api.products)[':id']['flows']['$get'],
  200
>['flows'][number]

export function flowQuery(productId: string, flowId: string) {
  return {
    queryKey: ['flow', productId, flowId] as const,
    queryFn: async () =>
      (
        await unwrap(
          api.products[':id'].flows[':flowId'].$get({
            param: { id: productId, flowId },
          }),
        )
      ).flow as Flow,
    // Who is inside changes by itself, and someone else may edit it.
    ...live,
  }
}

/** What is missing or wrong in the stored draft. The templates are checked here, with the lists the editor holds. */
export function checkQuery(
  productId: string,
  flowId: string,
  revision: number,
) {
  return {
    queryKey: ['flow-check', productId, flowId, revision] as const,
    queryFn: () =>
      unwrap(
        api.products[':id'].flows[':flowId'].check.$get({
          param: { id: productId, flowId },
          query: { templates: 'skip' },
        }),
      ),
  }
}

/** The state of a flow in a badge. */
export function stateOf(
  flow: Pick<Flow, 'status'> & { unpublished_changes?: boolean },
): { label: string; tone: Tone } {
  switch (flow.status) {
    case 'draft':
      return { label: 'Draft', tone: 'idle' }
    case 'on':
      return {
        label: flow.unpublished_changes ? 'On, with unpublished changes' : 'On',
        tone: 'good',
      }
    case 'finishing':
      return { label: 'Finishing', tone: 'warn' }
    case 'off':
      return { label: 'Off', tone: 'idle' }
  }
}

export function people(count: number): string {
  return count === 1 ? '1 person' : `${count} people`
}

export function newStep(
  type: DraftStep['type'],
  channels: Channel[],
): DraftStep {
  const id = newStepId(type)
  switch (type) {
    case 'wait':
      return { id, type, seconds: 24 * 60 * 60 }
    case 'message':
      return { id, type, channel_id: channels[0]?.id ?? null, message: {} }
    case 'condition':
      return {
        id,
        type,
        all: [{ path: '', op: 'eq', value: '' }],
        yes: [],
        no: [],
      }
    case 'end':
      return { id, type }
  }
}

/** The first words a message says: its template's name, or its first text. */
export function messageText(message: Message, kind: Kind | undefined): string {
  for (const { key } of kind?.messageFields ?? []) {
    const value = message[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/** A step in one line, and more about it below. */
export function stepWords(
  step: DraftStep,
  channels: Channel[],
  kinds: Kind[],
): { title: string; detail: string | null } {
  switch (step.type) {
    case 'wait':
      return {
        title: step.seconds ? `Wait ${durationLabel(step.seconds)}` : 'Wait',
        detail: null,
      }
    case 'message': {
      const channel = channels.find((one) => one.id === step.channel_id)
      const kind = kinds.find((one) => one.kind === channel?.kind)
      const text = messageText(step.message, kind)
      return {
        title: `Message · ${channel?.name ?? 'no channel'}`,
        detail: text === '' ? null : text,
      }
    }
    case 'condition':
      return {
        title:
          step.all.length === 0
            ? 'If'
            : `If ${step.all.map(conditionText).join(' and ')}`,
        detail: null,
      }
    case 'end':
      return { title: 'End', detail: null }
  }
}

/** What a coding agent does for this flow: make the app send what it needs. */
export function agentTaskOf(
  productId: string,
  { name, draft }: Pick<Flow, 'name' | 'draft'>,
  channels: Channel[],
  kinds: Kind[],
) {
  const steps = allSteps(draft.steps)
  const conditions = [
    ...draft.trigger.conditions,
    ...steps.flatMap((step) => (step.type === 'condition' ? step.all : [])),
  ]
  const messages = steps.filter((step) => step.type === 'message')
  const event = draft.trigger.event || '<the event that starts it>'
  const prompt = buildFlowPrompt({
    origin: window.location.origin,
    productId,
    flow: {
      name,
      event,
      otherEvents: [
        ...draft.exit_events,
        ...conditions.map((one) => one.event ?? ''),
      ],
      paths: conditions.map((one) => one.path ?? ''),
      messages: messages.map((step) => step.message),
      recipientTraits: messages.flatMap((step) => {
        const channel = channels.find((one) => one.id === step.channel_id)
        const kind = kinds.find((one) => one.kind === channel?.kind)
        return kind?.recipientTrait ? [kind.recipientTrait] : []
      }),
    },
  })
  return flowTask(event, prompt)
}

const wide = '(min-width: 1024px)'

/** Whether the settings fit beside the steps. If not, they open over them. */
export function useWide(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const query = window.matchMedia(wide)
      query.addEventListener('change', changed)
      return () => query.removeEventListener('change', changed)
    },
    () => window.matchMedia(wide).matches,
  )
}
