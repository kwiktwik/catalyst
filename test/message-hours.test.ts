import { env } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { opensAt, type SendHours } from '../src/worker/send-hours'
import {
  clearRuns,
  createFlowOk,
  flowCall,
  flowMessages,
  flowOf,
  hour,
  liveFlow,
  message,
  minute,
  newFlowSetup,
  problemsOf,
  pump,
  pumpEvents,
  textsSent,
  tickPump,
  turnOff,
  wait,
} from './flows'
import type { Setup } from './rules'
import { onlyDelivery, trackOk } from './waits'

/** Allowed hours of a flow's message (docs/FLOWS.md, "Allowed hours"). Time is only the `now` given to the queues and the cron. */

beforeEach(clearRuns)

afterEach(() => {
  vi.unstubAllGlobals()
})

const at = (iso: string) => Date.parse(`${iso}:00Z`)
const hours = (from: string, to: string, time_zone = 'UTC'): SendHours => ({
  from,
  to,
  time_zone,
})

it.each<[string, SendHours, string, string]>([
  // [what, the hours, due, goes out], both in UTC.
  ['inside', hours('09:00', '21:00'), '2027-01-10T09:00', '2027-01-10T09:00'],
  [
    'before they open',
    hours('09:00', '21:00'),
    '2027-01-10T08:59',
    '2027-01-10T09:00',
  ],
  [
    'the minute they close',
    hours('09:00', '21:00'),
    '2027-01-10T21:00',
    '2027-01-11T09:00',
  ],
  [
    'over midnight, before it',
    hours('22:00', '06:00'),
    '2027-01-10T23:30',
    '2027-01-10T23:30',
  ],
  [
    'over midnight, after it',
    hours('22:00', '06:00'),
    '2027-01-11T05:59',
    '2027-01-11T05:59',
  ],
  [
    'over midnight, outside',
    hours('22:00', '06:00'),
    '2027-01-11T06:00',
    '2027-01-11T22:00',
  ],
  [
    'a zone with half an hour',
    hours('08:00', '22:00', 'Asia/Kolkata'),
    '2027-01-10T17:00',
    '2027-01-11T02:30',
  ],
  // Berlin goes from 02:00 to 03:00 on 28 March 2027, at 01:00 UTC.
  [
    'the night the clocks go forward',
    hours('09:00', '21:00', 'Europe/Berlin'),
    '2027-03-27T21:00',
    '2027-03-28T07:00',
  ],
  [
    'an opening time the clocks jump over',
    hours('02:30', '05:00', 'Europe/Berlin'),
    '2027-03-28T00:10',
    '2027-03-28T01:00',
  ],
  [
    'hours the clocks jump over whole',
    hours('02:00', '03:00', 'Europe/Berlin'),
    '2027-03-28T00:10',
    '2027-03-29T00:00',
  ],
  // And from 03:00 back to 02:00 on 31 October 2027, at 01:00 UTC.
  [
    'the night the clocks go back',
    hours('09:00', '21:00', 'Europe/Berlin'),
    '2027-10-30T20:00',
    '2027-10-31T08:00',
  ],
  [
    'an opening time that comes twice',
    hours('02:30', '05:00', 'Europe/Berlin'),
    '2027-10-30T22:00',
    '2027-10-31T00:30',
  ],
])('%s', (_, allowed, due, goesOut) => {
  expect(new Date(opensAt(allowed, at(due))).toISOString()).toBe(
    new Date(at(goesOut)).toISOString(),
  )
  // Not only on the whole minute.
  if (due !== goesOut) {
    expect(opensAt(allowed, at(due) + 30_500)).toBe(at(goesOut))
  }
})

/** Midnight UTC, at least a day from now. */
const midnight = (Math.floor(Date.now() / (24 * hour)) + 2) * 24 * hour
const night = hours('22:00', '06:00')

const held = (setup: Setup, id: string, send_hours: SendHours) => ({
  ...message(id, setup.channelId),
  send_hours,
})

/** A person enters at `now` and gets as far as they can. */
async function enter(setup: Setup, now: number) {
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pump(setup, now)
}

it('holds a message until its hours open, over midnight, and that is no attempt', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([held(setup, 's1', night)]))
  await enter(setup, midnight + 7 * hour)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'scheduled',
    reason: null,
    attempts: 0,
    due_at: midnight + 22 * hour,
    held_until: midnight + 22 * hour,
    lease_until: null,
  })
  await tickPump(setup, midnight + 22 * hour - minute)
  expect(textsSent(setup)).toEqual([])
  await tickPump(setup, midnight + 22 * hour)
  expect(textsSent(setup)).toEqual(['s1'])

  await clearRuns()
  // 03:00 is inside, on the other side of midnight.
  await enter(setup, midnight + 27 * hour)
  expect(textsSent(setup)).toEqual(['s1', 's1'])
})

it('goes out by the clock of the zone on the day the clocks change', async () => {
  const setup = await newFlowSetup()
  const berlin = hours('09:00', '21:00', 'Europe/Berlin')
  await liveFlow(setup, flowOf([held(setup, 's1', berlin)]))
  await enter(setup, at('2027-03-27T21:00'))
  await tickPump(setup, at('2027-03-28T06:59'))
  expect(textsSent(setup)).toEqual([])
  await tickPump(setup, at('2027-03-28T07:00'))
  expect(textsSent(setup)).toEqual(['s1'])
})

it('an exit event while it is held stops it', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([held(setup, 's1', night)]))
  await enter(setup, midnight + 7 * hour)
  await trackOk(setup, { event: 'order_paid', user_id: 'u_1' })
  await pump(setup, midnight + 8 * hour)
  await tickPump(setup, midnight + 22 * hour)
  expect(textsSent(setup)).toEqual([])
  expect(await flowMessages(setup.productId)).toEqual([
    's1 skipped exit_event_happened',
  ])
})

it('a retry that falls outside the hours waits for them, and keeps its count', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([held(setup, 's1', night)]))
  setup.receiver.reply(503)
  const closing = midnight + 6 * hour
  await enter(setup, closing - 30_000)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'scheduled',
    attempts: 1,
    due_at: closing + 30_000,
    held_until: null,
  })
  await tickPump(setup, closing + 30_000)
  const waiting = await onlyDelivery(setup.productId)
  expect(waiting).toMatchObject({
    status: 'scheduled',
    attempts: 1,
    due_at: midnight + 22 * hour,
  })
  expect(waiting.last_error).toContain('503')
  setup.receiver.reply(200)
  await tickPump(setup, midnight + 22 * hour)
  expect(await onlyDelivery(setup.productId)).toMatchObject({
    status: 'sent',
    attempts: 2,
  })
})

it('the wait after a held message counts from when its hours open', async () => {
  const setup = await newFlowSetup()
  await liveFlow(
    setup,
    flowOf([
      held(setup, 's1', night),
      wait('s2', 3600),
      message('s3', setup.channelId),
    ]),
  )
  await enter(setup, midnight + 7 * hour)
  await tickPump(setup, midnight + 9 * hour)
  expect(textsSent(setup)).toEqual([])
  await tickPump(setup, midnight + 22 * hour)
  expect(textsSent(setup)).toEqual(['s1'])
  await tickPump(setup, midnight + 23 * hour - minute)
  expect(textsSent(setup)).toEqual(['s1'])
  await tickPump(setup, midnight + 23 * hour)
  expect(textsSent(setup)).toEqual(['s1', 's3'])
})

it('stopping the flow ends what is held for someone who came to its end; finishing waits for it', async () => {
  const setup = await newFlowSetup()
  const { id } = await liveFlow(setup, flowOf([held(setup, 's1', night)]))
  await enter(setup, midnight + 7 * hour)
  expect((await turnOff(setup, id, 'finish')).status).toBe('finishing')
  expect((await turnOff(setup, id, 'stop')).status).toBe('off')
  expect(await flowMessages(setup.productId)).toEqual(['s1 skipped flow_off'])
  await tickPump(setup, midnight + 22 * hour)
  expect(textsSent(setup)).toEqual([])
})

it('a flow turned off just before a message is held leaves nothing waiting', async () => {
  const setup = await newFlowSetup()
  const { id } = await liveFlow(setup, flowOf([held(setup, 's1', night)]))
  await trackOk(setup, { event: 'cart_abandoned', user_id: 'u_1' })
  await pumpEvents(setup, midnight + 7 * hour)
  // Its person came to the end, and the message is on the queue.
  await turnOff(setup, id, 'stop')
  await pump(setup, midnight + 7 * hour)
  expect(await flowMessages(setup.productId)).toEqual(['s1 skipped flow_off'])
})

it('a quick retry after "stop everyone on the old version" is not held for the hours either', async () => {
  const setup = await newFlowSetup()
  const { id } = await liveFlow(setup, flowOf([held(setup, 's1', night)]))
  setup.receiver.reply(503)
  const closing = midnight + 6 * hour
  await enter(setup, closing - 30_000)
  const draft = flowOf([held(setup, 's2', night)])
  expect((await flowCall(setup, 'PATCH', `/${id}`, { draft })).status).toBe(200)
  const people = { people: 'stop' }
  const published = await flowCall(setup, 'POST', `/${id}/publish`, people)
  expect(published.status).toBe(200)
  setup.receiver.reply(200)
  await tickPump(setup, closing + 30_000)
  await tickPump(setup, midnight + 22 * hour)
  expect(await flowMessages(setup.productId)).toEqual([
    's1 skipped version_stopped',
  ])
})

it('without hours a message goes out at any time', async () => {
  const setup = await newFlowSetup()
  await liveFlow(setup, flowOf([message('s1', setup.channelId)]))
  await enter(setup, midnight + 3 * hour)
  expect(textsSent(setup)).toEqual(['s1'])
})

it('the check names hours that cannot be used, and a save refuses what are no hours', async () => {
  const setup = await newFlowSetup()
  for (const [wrong, says] of [
    [hours('9', '21:00'), 'Enter both times'],
    [hours('09:00', '24:00'), 'Enter both times'],
    [hours('09:00', '21:00', ''), 'Choose a time zone.'],
    [hours('09:00', '21:00', 'Mars/Base'), 'There is no time zone Mars/Base.'],
    [hours('09:00', '09:00'), 'Leave at least 60 minutes'],
    [hours('23:30', '00:29'), 'Leave at least 60 minutes'],
    [
      { ...hours('09:00', '21:00'), time_zone_trait: 'properties.zone' },
      'as a path, like traits.time_zone',
    ],
  ] as const) {
    expect(
      await problemsOf(setup, flowOf([held(setup, 's1', wrong)])),
      JSON.stringify(wrong),
    ).toEqual([
      {
        step_id: 's1',
        field: 'send_hours',
        message: expect.stringContaining(says),
      },
    ])
  }
  const refused = await flowCall(setup, 'POST', '', {
    name: 'Bad',
    draft: flowOf([
      { ...message('s1', setup.channelId), send_hours: '9 to 5' },
    ]),
  })
  expect(refused.status).toBe(400)
})

it('Test says until when a message would wait', async () => {
  const setup = await newFlowSetup()
  await trackOk(setup, {
    event: 'cart_abandoned',
    user_id: 'u_1',
    event_id: 'e1',
  })
  await pump(setup)
  // An hour that is over, and one that is not, whatever the time is.
  const clock = (ms: number) =>
    new Date(Date.now() + ms).toISOString().slice(11, 16)
  const over = hours(clock(-3 * hour), clock(-hour))
  const open = hours(clock(-hour), clock(hour))
  const { id } = await createFlowOk(
    setup,
    flowOf([held(setup, 's1', over), held(setup, 's2', open)]),
  )
  const response = await flowCall(setup, 'POST', `/${id}/test`, {
    event_id: 'e1',
  })
  const { path } = (await response.json()) as {
    path: { held_until: string | null; stops: unknown[] }[]
  }
  expect(path).toMatchObject([
    {
      send_hours: over,
      stops: [],
      held_until: expect.stringMatching(/:00Z$|:00.000Z$/),
    },
    { send_hours: open, stops: [], held_until: null },
  ])
  expect(Date.parse(path[0]?.held_until ?? '')).toBeGreaterThan(
    Date.now() + 20 * hour,
  )
  const { results } = await env.DB.prepare(
    'SELECT 1 FROM deliveries WHERE product_id = ?1',
  )
    .bind(setup.productId)
    .all()
  expect(results).toEqual([])
})

it.each<[string, object | undefined, number]>([
  // The step says 09:00 to 21:00 in Berlin (UTC+1 in January). Due at 07:00 UTC, opens at …
  ['east of it: open already', { zone: 'Asia/Kolkata' }, 7],
  ['west of it: opens later', { zone: ' America/New_York ' }, 14],
  ['no time zone at all: the one of the step', { zone: 'Mars/Base' }, 8],
  ['not even text: the one of the step', { zone: 330 }, 8],
  ['nothing there: the one of the step', { zone: '' }, 8],
  ['no such trait: the one of the step', undefined, 8],
])("reads the hours in the person's own zone, %s", async (_, traits, opens) => {
  const setup = await newFlowSetup()
  const day = at('2027-01-20T00:00')
  const own: SendHours = {
    ...hours('09:00', '21:00', 'Europe/Berlin'),
    time_zone_trait: 'traits.zone',
  }
  const { id } = await liveFlow(
    setup,
    flowOf([
      held(setup, 's1', own),
      wait('s2', 3600),
      message('s3', setup.channelId),
    ]),
  )
  await trackOk(setup, {
    event: 'cart_abandoned',
    event_id: 'e1',
    user_id: 'u_1',
    ...(traits ? { traits } : {}),
  })
  await pump(setup, day + 7 * hour)
  if (opens > 7) {
    await tickPump(setup, day + opens * hour - minute)
    expect(textsSent(setup)).toEqual([])
    await tickPump(setup, day + opens * hour)
  }
  expect(textsSent(setup)).toEqual(['s1'])
  // The next wait counts from the same opening.
  await tickPump(setup, day + (opens + 1) * hour - minute)
  expect(textsSent(setup)).toEqual(['s1'])
  await tickPump(setup, day + (opens + 1) * hour)
  expect(textsSent(setup)).toEqual(['s1', 's3'])

  // Test shows the zone it used.
  const tried = await flowCall(setup, 'POST', `/${id}/test`, { event_id: 'e1' })
  const { path } = (await tried.json()) as { path: { send_hours: SendHours }[] }
  expect(path[0]?.send_hours.time_zone).toBe(
    { 7: 'Asia/Kolkata', 14: 'America/New_York' }[opens] ?? 'Europe/Berlin',
  )
})
