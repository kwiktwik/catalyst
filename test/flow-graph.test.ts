import { expect, it } from 'vitest'
import { type Drawn, drawFlow, type Took } from '../src/client/flows/graph'
import type { DraftStep } from '../src/worker/flows/definition'
import { limits } from '../src/worker/limits'

/** KWIK-2326: the steps of a flow as the parts and lines of the canvas. */

const wait = (id: string): DraftStep => ({ id, type: 'wait', seconds: 3600 })
const end = (id: string): DraftStep => ({ id, type: 'end' })
const either = (
  id: string,
  yes: DraftStep[] = [],
  no: DraftStep[] = [],
): DraftStep => ({ id, type: 'condition', all: [], yes, no })

/** Every line, `a>b`; `a-b` where nobody gets. */
const linesOf = (steps: DraftStep[]) =>
  drawFlow(steps, { gaps: false, exit: true }).lines.map(
    ({ from, to, dead }) => `${from}${dead ? '-' : '>'}${to}`,
  )

it.each<[string, DraftStep[], string[]]>([
  ['an empty flow', [], [':start>:finish']],
  ['steps in a row', [wait('a'), wait('b')], [':start>a', 'a>b', 'b>:finish']],
  [
    'both sides go on with the next step',
    [either('c', [wait('y')], [wait('n')]), wait('z')],
    [
      ':start>c',
      'c>c.yes',
      'c.yes>y',
      'c>c.no',
      'c.no>n',
      'y>c.join',
      'n>c.join',
      'c.join>z',
      'z>:finish',
    ],
  ],
  [
    'empty branches',
    [either('c')],
    [
      ':start>c',
      'c>c.yes',
      'c>c.no',
      'c.yes>c.join',
      'c.no>c.join',
      'c.join>:finish',
    ],
  ],
  [
    'an End on one side: only the other side goes on',
    [either('c', [wait('y')], [end('e')]), wait('z')],
    [
      ':start>c',
      'c>c.yes',
      'c.yes>y',
      'c>c.no',
      'c.no>e',
      'y>c.join',
      'c.join>z',
      'z>:finish',
    ],
  ],
  [
    'an End on both sides: nothing goes on',
    [either('c', [end('e')], [end('f')])],
    [':start>c', 'c>c.yes', 'c.yes>e', 'c>c.no', 'c.no>f'],
  ],
  [
    'a condition in a condition: it comes together inside first',
    [either('c', [either('d', [wait('y')])])],
    [
      ':start>c',
      'c>c.yes',
      'c.yes>d',
      'd>d.yes',
      'd.yes>y',
      'd>d.no',
      'y>d.join',
      'd.no>d.join',
      'c>c.no',
      'd.join>c.join',
      'c.no>c.join',
      'c.join>:finish',
    ],
  ],
  [
    'steps behind an End are drawn, on a line nobody takes',
    [end('e'), wait('a'), wait('b')],
    [':start>e', 'e-a', 'a-b'],
  ],
  [
    'and behind a condition where both sides end',
    [either('c', [end('e')], [end('f')]), wait('a')],
    [':start>c', 'c>c.yes', 'c.yes>e', 'c>c.no', 'c.no>f', 'c.join-a'],
  ],
])('%s', (_, steps, lines) => {
  expect(linesOf(steps)).toEqual(lines)
})

it('has a + on every line that someone takes, in the order the steps are read', () => {
  const steps = [wait('a'), either('c', [wait('y')], [end('e')]), wait('z')]
  const { parts } = drawFlow(steps, { gaps: true, exit: true })
  expect(parts.map(({ id }) => id)).toEqual([
    ':start',
    '+/0',
    'a',
    '+/1',
    'c',
    'c.yes',
    '+c.yes/0',
    'y',
    '+c.yes/1',
    'c.no',
    '+c.no/0',
    'e',
    'c.join',
    '+/2',
    'z',
    '+/3',
    ':finish',
    ':exit',
  ])
  expect(parts.find(({ id }) => id === '+c.yes/1')).toMatchObject({
    place: { list: 'c.yes', index: 1 },
  })
})

it('marks the way a test took, and no other line', () => {
  const steps = [
    either('c', [wait('y'), either('d', [end('e')], [wait('n')])], [wait('o')]),
    wait('z'),
  ]
  const taken = (sides: Record<string, Took>) =>
    drawFlow(steps, { gaps: false, exit: true, took: (id) => sides[id] })
      .lines.filter((line) => line.taken)
      .map(({ from, to }) => `${from}>${to}`)
  expect(taken({ c: 'yes', d: 'yes' })).toEqual([
    ':start>c',
    'c>c.yes',
    'c.yes>y',
    'y>d',
    'd>d.yes',
    'd.yes>e',
  ])
  expect(taken({ c: 'no' })).toEqual([
    ':start>c',
    'c>c.no',
    'c.no>o',
    'o>c.join',
    'c.join>z',
    'z>:finish',
  ])
  expect(linesOf(steps).length).toBeGreaterThan(12)
})

/** 20 steps, with conditions 3 deep on both sides. */
const deep = (level: number, id: string): DraftStep =>
  level === limits.conditionLevelsPerFlow
    ? either(id, [wait(`${id}y`)], [wait(`${id}n`)])
    : either(id, [deep(level + 1, `${id}y`)], [deep(level + 1, `${id}n`)])
const full = [
  wait('a'),
  wait('b'),
  deep(1, 'c'),
  wait('x'),
  wait('y'),
  end('z'),
]

function overlaps(parts: Drawn[]): string[] {
  return parts.flatMap((a, index) =>
    parts
      .slice(index + 1)
      .filter(
        (b) =>
          a.x < b.x + b.width &&
          b.x < a.x + a.width &&
          a.y < b.y + b.height &&
          b.y < a.y + a.height,
      )
      .map((b) => `${a.id} over ${b.id}`),
  )
}

it.each([true, false])(
  'no two parts of the largest flow overlap, however high its cards are (with a +: %s)',
  (gaps) => {
    const { parts } = drawFlow(full, { gaps, exit: true })
    const cards = parts.filter(({ type }) => type === 'step')
    expect(cards).toHaveLength(limits.stepsPerFlow)
    expect(overlaps(parts)).toEqual([])
    const heights = new Map(
      cards.map(({ id }, index) => [id, 60 + ((index * 97) % 300)]),
    )
    const drawn = drawFlow(full, { gaps, exit: true, heights })
    expect(overlaps(drawn.parts)).toEqual([])
    // A line only goes down.
    const at = new Map(drawn.parts.map((part) => [part.id, part]))
    for (const { from, to } of drawn.lines) {
      const above = at.get(from)
      expect((above?.y ?? 0) + (above?.height ?? 0)).toBeLessThan(
        at.get(to)?.y ?? 0,
      )
    }
  },
)
