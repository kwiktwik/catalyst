import { expect, it } from 'vitest'
import {
  allSteps,
  isInside,
  moveBy,
  moveTo,
  removeStep,
  sideOf,
} from '../src/client/flows/tree'
import type { DraftStep } from '../src/worker/flows/definition'

/** KWIK-2176 10.7: where Move up, Move down and a drag put a step. */

const end = (id: string): DraftStep => ({ id, type: 'end' })
const either = (id: string, yes: DraftStep[], no: DraftStep[]): DraftStep => ({
  id,
  type: 'condition',
  all: [],
  yes,
  no,
})

/** `a if(b|c) d`. */
function told(steps: DraftStep[] | null): string | null {
  if (steps === null) return null
  return steps
    .map((step) =>
      step.type === 'condition'
        ? `${step.id}(${told(step.yes)}|${told(step.no)})`
        : step.id,
    )
    .join(' ')
}

const steps = [end('a'), either('if', [end('b')], [end('c')]), end('x')]

it('Move up takes a step through every gap in reading order, and Move down back', () => {
  const way = [told(steps)]
  let now = steps
  for (let next = moveBy(now, 'x', -1); next; next = moveBy(now, 'x', -1)) {
    now = next
    way.push(told(now))
  }
  expect(way).toEqual([
    'a if(b|c) x',
    'a if(b|c x)',
    'a if(b|x c)',
    'a if(b x|c)',
    'a if(x b|c)',
    'a x if(b|c)',
    'x a if(b|c)',
  ])
  const back = [told(now)]
  for (let next = moveBy(now, 'x', 1); next; next = moveBy(now, 'x', 1)) {
    now = next
    back.push(told(now))
  }
  expect(back).toEqual(way.reverse())
})

it('a condition moves and goes with everything inside it, and never into itself', () => {
  expect(told(moveBy(steps, 'if', 1))).toBe('a x if(b|c)')
  expect(told(moveTo(steps, 'if', { list: '', index: 0 }))).toBe('if(b|c) a x')
  const inside = { list: sideOf('if', 'yes'), index: 1 }
  const condition = steps[1] as DraftStep
  expect(isInside(condition, inside)).toBe(true)
  expect(told(moveTo(steps, 'if', inside))).toBe('a if(b|c) x')
  expect(told(moveTo(steps, 'a', inside))).toBe('if(b a|c) x')
  // Its own gaps are where it is.
  expect(told(moveTo(steps, 'a', { list: '', index: 1 }))).toBe('a if(b|c) x')
  expect(told(removeStep(steps, 'if'))).toBe('a x')
  expect(allSteps(steps).map((step) => step.id)).toEqual([
    'a',
    'if',
    'b',
    'c',
    'x',
  ])
})
