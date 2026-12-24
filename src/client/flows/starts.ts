import type { FlowDraft } from '../../worker/flows/definition'
import type { Channel, SeenEventName } from '../rules/model'
import { newStep } from './model'

/** The three ways a new flow begins. */

const hour = 60 * 60

export const starts = [
  {
    id: 'welcome',
    label: 'Welcome',
    note: 'A message right after someone joins, and another one a day later.',
  },
  {
    id: 'reminder',
    label: 'Reminder that stops when done',
    note: 'Wait, then remind. Whoever does it in the meantime leaves and gets nothing.',
  },
  { id: 'blank', label: 'Start blank', note: 'An empty flow.' },
] as const

export type StartId = (typeof starts)[number]['id']

/** An event's name only when the app has sent it: a guess would look like it works. */
function known(name: string, seen: SeenEventName[]): string {
  return seen.some((one) => one.name === name) ? name : ''
}

export function startOf(
  id: StartId,
  channels: Channel[],
  seen: SeenEventName[],
): { name: string; draft: FlowDraft } {
  const empty: FlowDraft = {
    trigger: { event: '', conditions: [] },
    entry: 'once_at_a_time',
    exit_events: [],
    steps: [],
  }
  const wait = (seconds: number) =>
    ({ ...newStep('wait', channels), seconds }) as FlowDraft['steps'][number]
  switch (id) {
    case 'welcome':
      return {
        name: 'Welcome',
        draft: {
          ...empty,
          trigger: { event: known('signed_up', seen), conditions: [] },
          steps: [
            newStep('message', channels),
            wait(24 * hour),
            newStep('message', channels),
          ],
        },
      }
    case 'reminder':
      return {
        name: 'Reminder',
        draft: {
          ...empty,
          trigger: { event: known('cart_abandoned', seen), conditions: [] },
          exit_events: [known('order_paid', seen)],
          steps: [wait(hour), newStep('message', channels)],
        },
      }
    case 'blank':
      return { name: 'New flow', draft: empty }
  }
}
