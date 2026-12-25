import type { DraftStep } from '../../worker/flows/definition'

/**
 * The steps of a draft, nested in its conditions, and the ways the builder
 * changes them. Nothing here changes the list it is given.
 */

export type ConditionStep = DraftStep & { type: 'condition' }

/** A gap between steps. `list` is `''` for the outer list, or one side of a condition. */
export type Place = { list: string; index: number }

const outer = ''

/** A step id has no dot, so no two lists share a name. */
export function sideOf(stepId: string, side: 'yes' | 'no'): string {
  return `${stepId}.${side}`
}

/** The side of a condition that a list is, or `null` for the outer list. */
export function sideNamed(
  list: string,
): { stepId: string; word: 'Yes' | 'No' } | null {
  const [stepId, side] = list.split('.')
  return stepId && side ? { stepId, word: side === 'yes' ? 'Yes' : 'No' } : null
}

/** Every step in reading order. */
export function allSteps(steps: DraftStep[]): DraftStep[] {
  return steps.flatMap((step) =>
    step.type === 'condition'
      ? [step, ...allSteps(step.yes), ...allSteps(step.no)]
      : [step],
  )
}

/** Every list replaced by what `change` makes of it, from the outside in. */
function mapLists(
  steps: DraftStep[],
  change: (steps: DraftStep[], list: string) => DraftStep[],
  list = outer,
): DraftStep[] {
  return change(steps, list).map((step) =>
    step.type === 'condition'
      ? {
          ...step,
          yes: mapLists(step.yes, change, sideOf(step.id, 'yes')),
          no: mapLists(step.no, change, sideOf(step.id, 'no')),
        }
      : step,
  )
}

export function replaceStep(steps: DraftStep[], next: DraftStep): DraftStep[] {
  return mapLists(steps, (list) =>
    list.map((step) => (step.id === next.id ? next : step)),
  )
}

/** Without the step and everything inside it. */
export function removeStep(steps: DraftStep[], id: string): DraftStep[] {
  return mapLists(steps, (list) => list.filter((step) => step.id !== id))
}

export function insertStep(
  steps: DraftStep[],
  place: Place,
  step: DraftStep,
): DraftStep[] {
  return mapLists(steps, (list, name) =>
    name === place.list
      ? [...list.slice(0, place.index), step, ...list.slice(place.index)]
      : list,
  )
}

/** Every gap in reading order: before a step, inside it, after it. */
function places(steps: DraftStep[], list = outer): Place[] {
  return [
    { list, index: 0 },
    ...steps.flatMap((step, index) => [
      ...(step.type === 'condition'
        ? [
            ...places(step.yes, sideOf(step.id, 'yes')),
            ...places(step.no, sideOf(step.id, 'no')),
          ]
        : []),
      { list, index: index + 1 },
    ]),
  ]
}

function find(
  steps: DraftStep[],
  id: string,
  list = outer,
): { step: DraftStep; place: Place } | null {
  for (const [index, step] of steps.entries()) {
    if (step.id === id) return { step, place: { list, index } }
    if (step.type !== 'condition') continue
    const inside =
      find(step.yes, id, sideOf(step.id, 'yes')) ??
      find(step.no, id, sideOf(step.id, 'no'))
    if (inside) return inside
  }
  return null
}

/** The step right before a gap in its own list, or `null` at the start of it. */
export function stepBefore(
  steps: DraftStep[],
  { list, index }: Place,
): DraftStep | null {
  return (
    allSteps(steps).find((step) => {
      const place = find(steps, step.id)?.place
      return place?.list === list && place.index === index - 1
    }) ?? null
  )
}

export function findStep(steps: DraftStep[], id: string): DraftStep | null {
  return find(steps, id)?.step ?? null
}

/** Whether a gap is inside this step, where the step itself cannot go. */
export function isInside(step: DraftStep, { list }: Place): boolean {
  return places([step]).some((one) => one.list !== outer && one.list === list)
}

/** The step put into another gap of the same steps. */
export function moveTo(
  steps: DraftStep[],
  id: string,
  { list, index }: Place,
): DraftStep[] {
  const from = find(steps, id)
  if (!from || isInside(from.step, { list, index })) return steps
  // Taking it out closes its own gap.
  const shift = from.place.list === list && from.place.index < index ? 1 : 0
  return insertStep(
    removeStep(steps, id),
    { list, index: index - shift },
    from.step,
  )
}

/**
 * One gap up (-1) or down (1) in reading order, so by repeating it a step gets
 * everywhere a drag gets it: also into a condition's sides, and out again.
 * `null` at the top and at the bottom.
 */
export function moveBy(
  steps: DraftStep[],
  id: string,
  by: -1 | 1,
): DraftStep[] | null {
  const from = find(steps, id)
  if (!from) return null
  const rest = removeStep(steps, id)
  const gaps = places(rest)
  const at = gaps.findIndex(
    ({ list, index }) => list === from.place.list && index === from.place.index,
  )
  const to = gaps[at + by]
  return to ? insertStep(rest, to, from.step) : null
}

/** An id no step of this flow has or had: numbers would come back after a step is removed. */
export function newStepId(type: DraftStep['type']): string {
  return `${type}_${crypto.randomUUID().slice(0, 8)}`
}
