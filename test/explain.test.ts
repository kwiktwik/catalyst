import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import {
  deliveryFix,
  type ExplainedDelivery,
  outcomeSentence,
  reasons,
} from '../src/worker/explain'

/** KWIK-2169 3.5: no reason code reaches a person without a sentence and a fix. Runs in node: it reads the source. */

const worker = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/worker',
)

/** Every reason code the Worker writes: in a skip, an adapter's result or an `UPDATE`. */
function writtenCodes(): string[] {
  const codes = new Set<string>()
  for (const file of readdirSync(worker, { recursive: true }) as string[]) {
    if (!file.endsWith('.ts')) continue
    const source = readFileSync(path.join(worker, file), 'utf8')
    for (const match of source.matchAll(
      /(?:\breason(?: =|:)|\bskip\(\s*writer,)\s*'([a-z]+(?:_[a-z]+)*)'/g,
    )) {
      if (match[1]) codes.add(match[1])
    }
  }
  return [...codes].sort()
}

it('every reason code the Worker writes has a sentence, and a fix with a place to make it', () => {
  const written = writtenCodes()
  // The search itself works: one of each way a code is written.
  expect(written).toEqual(
    expect.arrayContaining([
      'invalid_address',
      'missing_variable',
      'outcome_unknown',
      'retries_exhausted',
      'rule_off',
      'unsubscribed',
    ]),
  )
  expect(written.filter((code) => !Object.hasOwn(reasons, code))).toEqual([])
  for (const [code, { sentence, fix }] of Object.entries(reasons)) {
    for (const detail of [null, 'user.traits.name']) {
      expect(sentence(detail), code).toMatch(/^[A-Z].+\.$/)
      expect(fix(detail, 'flow').text, code).toMatch(/^[A-Z].+\.$/)
      expect(fix(detail, 'flow').link, code).not.toBeNull()
    }
  }
})

const failed: ExplainedDelivery = {
  status: 'failed',
  reason: 'The provider said no.',
  last_error: null,
  attempts: 1,
  not_now: 0,
  held_until: null,
  waits_for: null,
  due_at: null,
  delivered_at: null,
  read_at: null,
  bounced_at: null,
  complained_at: null,
  flow_id: null,
  rule_deleted: false,
  channel_removed: false,
}

it.each([
  ["a provider's own sentence", {}, 'channel'],
  ['its channel is removed', { channel_removed: true }, 'rule'],
  [
    'its channel and rule are gone',
    { channel_removed: true, rule_deleted: true },
    'new_rule',
  ],
  ['the rule is off', { reason: 'rule_off' }, 'rule'],
  [
    'the rule is deleted',
    { reason: 'rule_off', rule_deleted: true },
    'new_rule',
  ],
  [
    'a flow with a removed channel',
    { flow_id: 'flow_1', channel_removed: true },
    'flow',
  ],
  [
    'a message of a flow',
    { flow_id: 'flow_1', reason: 'missing_variable' },
    'flow',
  ],
  [
    'the flow is deleted',
    { flow_id: 'flow_1', reason: 'flow_off', rule_deleted: true },
    'new_flow',
  ],
])('a fix never points at something that is gone: %s', (_, change, place) => {
  expect(deliveryFix({ ...failed, ...change })?.link?.place).toBe(place)
})

it.each([
  [
    { path: 'properties.total', op: 'gte', found: '200', needed: '1000' },
    'Big: not sent. properties.total was 200, needs at least 1000.',
  ],
  [
    { path: 'properties.total', op: 'gt', found: '"2000"', needed: '1000' },
    'Big: not sent. properties.total was the text "2000", needs more than 1000.',
  ],
  [
    { path: 'traits.plan', op: 'eq', needed: '"pro"' },
    'Big: not sent. traits.plan was not set, needs "pro".',
  ],
  [
    { path: 'traits.plan', op: 'exists', found: 'null' },
    'Big: not sent. traits.plan was not set, needs to be set.',
  ],
  [
    { path: 'traits.plan', op: 'not_exists', found: '"pro"' },
    'Big: not sent. traits.plan was "pro", must not be set.',
  ],
] as const)('%o reads "%s"', (failure, sentence) => {
  expect(
    outcomeSentence(
      { result: 'condition_failed', rule_id: 'rule_1', ...failure },
      'Big',
    ),
  ).toBe(sentence)
})
