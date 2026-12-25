import type { DraftStep } from '../../worker/flows/definition'
import { type Place, sideOf } from './tree'

/**
 * The steps of a flow as a drawing: its parts, each with a place, and the lines
 * between them. Everything is worked out from the steps, and nothing is stored.
 *
 * A list of steps is a straight column. Under a condition stand the columns of
 * Yes and No, left and right of the line it is on. A column is as wide as what
 * is in it, so no two parts can lie over each other.
 */

export type Part =
  | { id: string; type: 'start' | 'finish' | 'exit' }
  /** `list` as `Place` calls it. */
  | { id: string; type: 'step'; step: DraftStep; list: string }
  /** The word above one side of the condition `of`. */
  | { id: string; type: 'side'; side: 'yes' | 'no'; of: string }
  /** A + on a line. */
  | { id: string; type: 'gap'; place: Place }
  /** Where the two sides of a condition come together. */
  | { id: string; type: 'join' }

export type Drawn = Part & {
  x: number
  y: number
  width: number
  height: number
}

export type Line = {
  from: string
  to: string
  /** The way the tested event went. */
  taken: boolean
  /** Behind an End: nobody gets here. */
  dead: boolean
}

export type Drawing = { parts: Drawn[]; lines: Line[] }

export type Took = 'yes' | 'no'

export type DrawingOptions = {
  /** Whether steps can be added. */
  gaps: boolean
  /** Whether it says what ends the flow early. */
  exit: boolean
  /** The heights of the cards, as far as they were measured. */
  heights?: ReadonlyMap<string, number>
  /** While a test is shown: the side its event took at a condition. */
  took?: (stepId: string) => Took | undefined
}

/** A card is as high as its text, so this is only where it starts. */
const sizes: Record<Part['type'], { width: number; height: number }> = {
  start: { width: 280, height: 64 },
  step: { width: 280, height: 64 },
  exit: { width: 280, height: 64 },
  finish: { width: 160, height: 28 },
  side: { width: 40, height: 20 },
  gap: { width: 160, height: 36 },
  join: { width: 8, height: 8 },
}

/** Between two parts of a column, with a + between them and without one. */
const nearby = 12
const apart = 32
/** Where lines turn to another column. */
export const turn = 16
/** Between the columns of Yes and No. */
const between = 24

type Column = Drawing & {
  /** How far it reaches to each side of its line, which is at 0. */
  left: number
  right: number
  bottom: number
  /** The part its way comes out of. */
  last: string
  taken: boolean
  dead: boolean
}

export function drawFlow(steps: DraftStep[], options: DrawingOptions): Drawing {
  const space = options.gaps ? nearby : apart

  function drawColumn(
    list: string,
    listSteps: DraftStep[],
    head: Part,
    from: { id: string; y: number; taken: boolean; dead: boolean } | null,
  ): Column {
    const parts: Drawn[] = []
    const lines: Line[] = []
    let [left, right] = [0, 0]
    let y = from?.y ?? 0
    let last = from?.id ?? null
    let taken = from ? from.taken : options.took !== undefined
    let dead = from?.dead ?? false

    const put = (part: Part) => {
      const { width, height: usual } = sizes[part.type]
      const height = options.heights?.get(part.id) ?? usual
      parts.push({ ...part, x: -width / 2, y, width, height })
      if (last !== null) lines.push({ from: last, to: part.id, taken, dead })
      left = Math.max(left, width / 2)
      right = Math.max(right, width / 2)
      y += height + space
      last = part.id
    }
    const putGap = (index: number) => {
      if (!options.gaps) return
      put({
        id: `+${list}/${index}`,
        type: 'gap',
        place: { list, index },
      })
    }

    put(head)
    putGap(0)
    for (const [index, step] of listSteps.entries()) {
      const more = index < listSteps.length - 1
      put({ id: step.id, type: 'step', step, list })
      if (step.type === 'end') {
        taken = false
        dead = true
      }
      if (step.type === 'condition') {
        const top = y - space + 2 * turn
        const took = taken ? options.took?.(step.id) : undefined
        const drawSide = (side: Took) =>
          drawColumn(
            sideOf(step.id, side),
            step[side],
            { id: `${step.id}.${side}`, type: 'side', side, of: step.id },
            { id: step.id, y: top, taken: took === side, dead },
          )
        const yes = drawSide('yes')
        const no = drawSide('no')
        for (const [side, by] of [
          [yes, -between / 2 - yes.right],
          [no, between / 2 + no.left],
        ] as const) {
          parts.push(...side.parts.map((part) => ({ ...part, x: part.x + by })))
          lines.push(...side.lines)
          left = Math.max(left, side.left - by)
          right = Math.max(right, side.right + by)
        }
        const open = [yes, no].filter((side) => !side.dead)
        taken = open.some((side) => side.taken)
        dead = open.length === 0
        y = Math.max(yes.bottom, no.bottom) + 2 * turn
        if (!dead || more) {
          last = null
          const join = `${step.id}.join`
          put({ id: join, type: 'join' })
          for (const side of open) {
            const { last: end, taken: went } = side
            lines.push({ from: end, to: join, taken: went, dead: false })
          }
        }
      }
      // After the last End there is no line that a step could go on.
      if (!dead || more) putGap(index + 1)
    }
    return {
      parts,
      lines,
      left,
      right,
      bottom: y - space,
      last: last ?? head.id,
      taken,
      dead,
    }
  }

  const { parts, lines, bottom, last, taken, dead } = drawColumn(
    '',
    steps,
    { id: ':start', type: 'start' },
    null,
  )
  let y = bottom + space
  const below = (part: Part) => {
    const { width, height: usual } = sizes[part.type]
    const height = options.heights?.get(part.id) ?? usual
    parts.push({ ...part, x: -width / 2, y, width, height })
    y += height
  }
  if (!dead) {
    below({ id: ':finish', type: 'finish' })
    lines.push({ from: last, to: ':finish', taken, dead })
  }
  // On no line: it holds wherever a person is.
  y += apart
  if (options.exit) below({ id: ':exit', type: 'exit' })
  return { parts, lines }
}

/** The smallest box around all of it. */
export function boxOf(parts: Drawn[]) {
  const x = Math.min(...parts.map((part) => part.x))
  const y = Math.min(...parts.map((part) => part.y))
  return {
    x,
    y,
    width: Math.max(...parts.map((part) => part.x + part.width)) - x,
    height: Math.max(...parts.map((part) => part.y + part.height)) - y,
  }
}
