import { expect, it } from 'vitest'
import { flowDifferences } from '../src/client/flows/diff'
import type { DraftStep, FlowDraft } from '../src/worker/flows/definition'

/** KWIK-2179 13.2: what the approval of a publish says is different. Nothing that differs may be left out. */

const channels = [
  { id: 'ch_1', name: 'Shop', kind: 'k' },
  // The same name, so only the id tells them apart.
  { id: 'ch_2', name: 'Shop', kind: 'k' },
]
const kinds = [
  {
    kind: 'k',
    messageFields: [
      { key: 'text', label: 'Text', type: 'text' as const, required: true },
    ],
  },
]

const message = (id: string, text = 'Hi', channel_id = 'ch_1'): DraftStep => ({
  id,
  type: 'message',
  channel_id,
  message: { text },
})
const wait = (id: string, seconds = 3600): DraftStep => ({
  id,
  type: 'wait',
  seconds,
})
const either = (
  id: string,
  yes: DraftStep[],
  no: DraftStep[] = [],
  value: string | number = 'pro',
): DraftStep => ({
  id,
  type: 'condition',
  all: [{ path: 'traits.plan', op: 'eq', value }],
  yes,
  no,
})

const flow = (
  steps: DraftStep[],
  more: Partial<FlowDraft> = {},
): FlowDraft => ({
  trigger: { event: 'cart_abandoned', conditions: [] },
  entry: 'once_at_a_time',
  exit_events: ['order_paid'],
  steps,
  ...more,
})

const base = [wait('w'), message('m'), either('c', [message('y')])]

const told = (next: FlowDraft, live = flow(base)) =>
  flowDifferences(live, next, channels, kinds).map(
    ({ label, before, after }) => `${label}: ${before} > ${after}`,
  )

it('says nothing for the same flow', () => {
  expect(told(flow(structuredClone(base)))).toEqual([])
})

it.each<[string, FlowDraft, string[]]>([
  [
    'the trigger, the entry and the exit events',
    flow(base, {
      trigger: {
        event: 'cart_left',
        conditions: [{ path: 'properties.total', op: 'gt', value: 5 }],
      },
      entry: 'every_time',
      exit_events: [],
    }),
    [
      'Starts on: cart_abandoned > cart_left',
      'Only when: Every time > properties.total is more than 5',
      'One person starts it: Once at a time > Every time',
      'Ends early on: order_paid > Nothing',
    ],
  ],
  [
    'a wait, a text and a check',
    flow([
      wait('w', 7200),
      message('m', 'Bye'),
      either('c', [message('y')], [], 'free'),
    ]),
    [
      'Step 1: Wait 1 hour > Wait 2 hours',
      'Step 2, Text: Hi > Bye',
      'Step 3, checks: traits.plan is "pro" > traits.plan is "free"',
    ],
  ],
  [
    'the time before entering again, the message cap and the allowed hours',
    flow(
      [
        wait('w'),
        {
          ...message('m'),
          send_hours: { from: '21:00', to: '09:00', time_zone: 'Asia/Kolkata' },
        } as DraftStep,
        base[2] as DraftStep,
      ],
      { not_counted: true, no_reentry_seconds: 86_400 },
    ),
    [
      'Can enter again: At once > After 1 day',
      'Message cap: Counted > Not counted, and not stopped by it',
      'Step 2, allowed hours: Any hour > 21:00 to 09:00, Asia/Kolkata',
    ],
  ],
  [
    'the kind of a message',
    flow([
      wait('w'),
      { ...message('m'), transactional: true } as DraftStep,
      base[2] as DraftStep,
    ]),
    ['Step 2, kind of message: Marketing > Transactional'],
  ],
  [
    'another channel with the same name',
    flow([wait('w'), message('m', 'Hi', 'ch_2'), base[2] as DraftStep]),
    ['Step 2, channel: Shop > Shop'],
  ],
  [
    'a new step and one that is gone',
    flow([message('m'), message('n', 'More'), base[2] as DraftStep]),
    [
      'Step 2, new: Not there > Message · Shop\nText: More',
      'Step 1 before, removed: Wait 1 hour > Not there',
    ],
  ],
  [
    'an id used again for another type',
    flow([message('w'), message('m'), base[2] as DraftStep]),
    [
      'Step 1, new: Not there > Message · Shop\nText: Hi',
      'Step 1 before, removed: Wait 1 hour > Not there',
    ],
  ],
])('names %s', (_, next, expected) => {
  expect(told(next)).toEqual(expected)
})

it.each([
  ['two steps the other way round', [base[1], base[0], base[2]]],
  [
    'a step moved to the other side of a condition',
    [base[0], base[1], either('c', [], [message('y')])],
  ],
  [
    'a step moved out of a condition',
    [...base.slice(0, 2), either('c', []), message('y')],
  ],
])('shows the whole order for %s', (_, steps) => {
  const rows = flowDifferences(
    flow(base),
    flow(steps as DraftStep[]),
    channels,
    kinds,
  )
  expect(rows.map((row) => row.label)).toEqual(['Order of the steps'])
  expect(rows[0]?.before).toBe(
    '1. Wait 1 hour\n2. Message · Shop\n3. If traits.plan is "pro"\n   Yes:\n   4. Message · Shop',
  )
  expect(rows[0]?.after).not.toBe(rows[0]?.before)
})

it('a condition taken away from around its steps still shows', () => {
  expect(
    told(flow([wait('w'), message('m'), message('y')])).join('\n'),
  ).toMatch(/Step 3 before, removed.*Order of the steps/s)
})
