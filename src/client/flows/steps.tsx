import { type ReactNode, useState } from 'react'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { keyLabel } from '../../worker/flows/key'
import type { PathStep } from '../../worker/flows/try'
import { conditionText, durationLabel } from '../../worker/flows/words'
import { limits } from '../../worker/limits'
import type { Channel, Kind } from '../rules/model'
import { Menu, type MenuItem, RowMenu, StatusBadge, type Tone } from '../ui'
import { type Icon, StepIcon } from './icons'
import { stepWords } from './step-words'
import {
  allSteps,
  findStep,
  isInside,
  moveBy,
  type Place,
  sideNamed,
  sideOf,
  stepBefore,
} from './tree'
import { type Look, Visual } from './visual'

/** What is open beside the steps: a step's id, or one of the parts that are always there. */
export type Open = string | null
export const startPart = ':start'
export const exitPart = ':exit'
export const testPart = ':test'

/** What Test found, for the marks on the steps. */
export type Way = {
  /** Why the event would not start the flow, or has ended it. */
  stops: string[]
  steps: ReadonlyMap<string, PathStep>
}

type Shared = {
  draft: FlowDraft
  channels: Channel[]
  kinds: Kind[]
  open: Open
  /** `null` while no test is shown. */
  way: Way | null
  problemsOf: (part: string) => string[]
  warningsOf: (part: string) => string[]
  onOpen: (part: string) => void
  onInsert: (place: Place, type: DraftStep['type']) => void
  onMove: (stepId: string, by: -1 | 1) => void
  onDrop: (stepId: string, place: Place) => void
  onRemove: (stepId: string) => void
}

type ListProps = Shared & {
  /** Its place among all steps, from 1, as the buttons call it. */
  numbers: ReadonlyMap<string, number>
  dragged: string | null
  onDrag: (stepId: string | null) => void
}

const kindsOfStep: { type: DraftStep['type']; label: string; note: string }[] =
  [
    { type: 'message', label: 'Message', note: 'Send something' },
    { type: 'wait', label: 'Wait', note: 'Minutes, hours or days' },
    { type: 'condition', label: 'Condition', note: 'Go one way or another' },
    { type: 'end', label: 'End', note: 'Leave the flow here' },
  ]

/** Where a gap is, like "after step 2". */
function gapWords({ draft, numbers }: ListProps, place: Place): string {
  const before = stepBefore(draft.steps, place)
  if (before) return `after step ${numbers.get(before.id)}`
  const side = sideNamed(place.list)
  return side
    ? `at the start of ${side.word} in step ${numbers.get(side.stepId)}`
    : 'at the start'
}

/** The gap between two steps: adds one there, and takes one that is dragged. */
function Gap({ place, ...list }: ListProps & { place: Place }) {
  const [over, setOver] = useState(false)
  const { dragged, draft } = list
  // With no step yet, it says what to do.
  const first = list.numbers.size === 0
  const step = dragged === null ? null : findStep(draft.steps, dragged)
  const takes = step !== null && !isInside(step, place)
  const full = list.numbers.size >= limits.stepsPerFlow
  const items: MenuItem[] = kindsOfStep.map(({ type, label, note }) => ({
    label,
    note: full ? `A flow takes at most ${limits.stepsPerFlow} steps` : note,
    disabled: full,
    onSelect: () => list.onInsert(place, type),
  }))
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Move up and Move down do the same without a mouse
    <div
      data-gap={`${place.list}/${place.index}`}
      className={`flex min-h-9 items-center justify-center rounded-md border border-dashed ${over && takes ? 'border-accent bg-accent-soft' : takes ? 'border-line-strong' : 'border-transparent'}`}
      onDragOver={(event) => {
        if (!takes) return
        event.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        event.preventDefault()
        setOver(false)
        if (takes && dragged !== null) list.onDrop(dragged, place)
        // The dragged card may be drawn anew, and then says nothing itself.
        list.onDrag(null)
      }}
    >
      <Menu
        label={
          first ? 'Add the first step' : `Add a step ${gapWords(list, place)}`
        }
        align="start"
        trigger={
          <>
            <svg
              aria-hidden="true"
              viewBox="0 0 12 12"
              className="h-3 w-3 fill-none stroke-current stroke-2"
            >
              <path d="M6 1v10M1 6h10" />
            </svg>
            {first ? 'Add the first step' : null}
          </>
        }
        triggerLook="inline-flex min-h-6 min-w-6 items-center justify-center gap-2 rounded-full border border-line-strong bg-card px-1.5 py-1 text-sm text-ink hover:border-accent hover:text-accent"
        items={items}
      />
    </div>
  )
}

function Mark({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <div className="mt-1">
      <StatusBadge tone={tone}>{children}</StatusBadge>
    </div>
  )
}

/** What the tested event does at this step. */
function PathMark({ at }: { at: PathStep | undefined }) {
  if (!at) return <Mark tone="idle">Not on this path</Mark>
  switch (at.type) {
    case 'wait':
      return <Mark tone="good">Waits here, then goes on</Mark>
    case 'end':
      return <Mark tone="good">Leaves here</Mark>
    case 'message':
      return at.stops.length === 0 ? (
        <Mark tone="good">
          {at.held_until ? 'Would wait for its hours' : 'Would send'}
        </Mark>
      ) : (
        <>
          <Mark tone="warn">Would be skipped</Mark>
          <ul className="mt-1 text-xs text-muted">
            {at.stops.map((stop) => (
              <li key={`${stop.code} ${stop.sentence}`}>{stop.sentence}</li>
            ))}
          </ul>
        </>
      )
    case 'condition':
      return (
        <>
          <Mark tone="good">Goes to {at.took === 'yes' ? 'Yes' : 'No'}</Mark>
          <ul className="mt-1 text-xs text-muted">
            {at.checks.map(({ sentence }) =>
              sentence === null ? null : <li key={sentence}>{sentence}</li>,
            )}
          </ul>
        </>
      )
  }
}

/** One line of the flow: a button that opens it (its settings, or who is there), with its problems and its mark under it. */
export function Card({
  part,
  icon,
  title,
  detail,
  open,
  problems,
  warnings,
  mark,
  handle,
  menu,
  onOpen,
}: {
  part: string
  icon: Icon
  title: string
  detail: ReactNode
  open: boolean
  problems: string[]
  warnings?: string[]
  mark: ReactNode
  handle?: ReactNode
  menu?: ReactNode
  onOpen: (part: string) => void
}) {
  return (
    <div
      data-part={part}
      className={`flex items-start gap-2 rounded-md border bg-card p-3 ${open ? 'border-accent ring-1 ring-accent' : problems.length > 0 ? 'border-bad' : 'border-line-strong'}`}
    >
      {handle}
      {/* Its first line is level with the button beside it. */}
      <div className={`min-w-0 flex-1 ${menu ? 'pt-1.5' : ''}`}>
        <button
          type="button"
          aria-current={open ? 'true' : undefined}
          onClick={() => onOpen(part)}
          className="flex w-full items-start gap-2 rounded-sm text-left hover:text-accent"
        >
          <StepIcon icon={icon} />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="line-clamp-3 font-medium">{title}</span>
            {detail ? (
              <span className="line-clamp-2 text-muted">{detail}</span>
            ) : null}
          </span>
        </button>
        <div className="pl-6 [overflow-wrap:anywhere]">
          {problems.map((problem) => (
            <p key={problem} className="mt-1 text-bad">
              {problem}
            </p>
          ))}
          {warnings?.map((warning) => (
            <p key={warning} className="mt-1 text-warn">
              {warning}
            </p>
          ))}
          {mark}
        </div>
      </div>
      {menu}
    </div>
  )
}

/** Drawn, and only for a mouse: `⋯` moves a step too. */
function Handle({
  stepId,
  onDrag,
}: {
  stepId: string
  onDrag: ListProps['onDrag']
}) {
  return (
    <span
      aria-hidden="true"
      title="Drag to move"
      draggable
      data-handle={stepId}
      className="nopan hidden shrink-0 cursor-grab pt-2 text-muted lg:block"
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('text/plain', stepId)
        const card = event.currentTarget.parentElement
        if (card) event.dataTransfer.setDragImage(card, 8, 8)
        // A change of the page inside this event would end the drag.
        setTimeout(() => onDrag(stepId))
      }}
      onDragEnd={() => onDrag(null)}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 8 16"
        className="h-4 w-2 fill-current"
      >
        {[3, 8, 13].flatMap((y) =>
          [2, 6].map((x) => <circle key={`${x} ${y}`} cx={x} cy={y} r="1" />),
        )}
      </svg>
    </span>
  )
}

function Side({
  side,
  step,
  ...list
}: ListProps & {
  side: 'yes' | 'no'
  step: DraftStep & { type: 'condition' }
}) {
  const word = side === 'yes' ? 'Yes' : 'No'
  return (
    <fieldset className="min-w-0 border-l-2 border-line-strong pl-3">
      <legend className="sr-only">
        {word}, step {list.numbers.get(step.id)}
      </legend>
      <p aria-hidden="true" className="pt-2 text-xs font-medium text-muted">
        {word}
      </p>
      <StepList {...list} steps={step[side]} name={sideOf(step.id, side)} />
    </fieldset>
  )
}

/** A step with its settings behind it, and its moves behind `⋯`. */
function StepCard({ step, ...list }: ListProps & { step: DraftStep }) {
  const { draft, way } = list
  const { title, detail } = stepWords(
    step,
    list.channels,
    list.kinds,
    draft.steps,
  )
  return (
    <Card
      part={step.id}
      icon={step.type}
      title={title}
      detail={detail}
      open={list.open === step.id}
      problems={list.problemsOf(step.id)}
      warnings={list.warningsOf(step.id)}
      mark={way ? <PathMark at={way.steps.get(step.id)} /> : null}
      onOpen={list.onOpen}
      handle={<Handle stepId={step.id} onDrag={list.onDrag} />}
      menu={
        <RowMenu
          of={`step ${list.numbers.get(step.id)}, ${title}`}
          items={[
            {
              label: 'Move up',
              disabled: moveBy(draft.steps, step.id, -1) === null,
              onSelect: () => list.onMove(step.id, -1),
            },
            {
              label: 'Move down',
              disabled: moveBy(draft.steps, step.id, 1) === null,
              onSelect: () => list.onMove(step.id, 1),
            },
            {
              label: 'Remove',
              note:
                step.type === 'condition' &&
                step.yes.length + step.no.length > 0
                  ? 'With the steps inside it'
                  : undefined,
              onSelect: () => list.onRemove(step.id),
            },
          ]}
        />
      }
    />
  )
}

function StepList({
  steps,
  name,
  ...list
}: ListProps & {
  steps: DraftStep[]
  /** As `Place` calls the list. */
  name: string
}) {
  return (
    <ol>
      <li>
        <Gap {...list} place={{ list: name, index: 0 }} />
      </li>
      {steps.map((step, index) => (
        <li key={step.id}>
          <StepCard {...list} step={step} />
          {step.type === 'condition' ? (
            <div className="ml-3 space-y-1 sm:ml-5">
              <Side {...list} step={step} side="yes" />
              <Side {...list} step={step} side="no" />
            </div>
          ) : null}
          <Gap {...list} place={{ list: name, index: index + 1 }} />
        </li>
      ))}
    </ol>
  )
}

/** The whole flow, top to bottom: what starts it, its steps, what ends it early. */
export function Steps({ look, ...props }: Shared & { look: Look }) {
  const { draft, open, way, problemsOf, onOpen } = props
  const [dragged, setDragged] = useState<string | null>(null)
  const { trigger, exit_events } = draft
  const exits = exit_events.filter((name) => name !== '')
  const list: ListProps = {
    ...props,
    numbers: new Map(
      allSteps(draft.steps).map((step, index) => [step.id, index + 1]),
    ),
    dragged,
    onDrag: setDragged,
  }
  const start = (
    <Card
      part={startPart}
      icon="start"
      title={
        trigger.event
          ? `When ${trigger.event} arrives`
          : 'When an event arrives'
      }
      detail={
        [
          trigger.conditions.length > 0
            ? `and ${trigger.conditions.map(conditionText).join(' and ')}`
            : '',
          draft.key ? `One run per ${keyLabel(draft.key)}` : '',
          draft.no_reentry_seconds
            ? `Not again for ${durationLabel(draft.no_reentry_seconds)}`
            : '',
          draft.holdout_percent ? `Holds out ${draft.holdout_percent}%` : '',
        ]
          .filter(Boolean)
          .join(' · ') || null
      }
      open={open === startPart}
      problems={problemsOf(startPart)}
      warnings={props.warningsOf(startPart)}
      mark={
        way ? (
          way.stops.length === 0 ? (
            <Mark tone="good">Starts here</Mark>
          ) : (
            <>
              <Mark tone="warn">This event would not go through</Mark>
              <ul className="mt-1 text-xs text-muted">
                {way.stops.map((sentence) => (
                  <li key={sentence}>{sentence}</li>
                ))}
              </ul>
            </>
          )
        ) : null
      }
      onOpen={onOpen}
    />
  )
  const exit = (
    <Card
      part={exitPart}
      icon="exit"
      title={
        exits.length > 0
          ? `Leaves early when ${exits.join(' or ')} arrives`
          : 'Nobody leaves early'
      }
      detail={exits.length > 0 ? null : 'Add an event that ends the flow'}
      open={open === exitPart}
      problems={problemsOf(exitPart)}
      warnings={props.warningsOf(exitPart)}
      mark={null}
      onOpen={onOpen}
    />
  )
  if (look === 'visual') {
    return (
      <Visual
        steps={draft.steps}
        open={open}
        start={start}
        exit={exit}
        drawStep={(step) => <StepCard {...list} step={step} />}
        drawGap={(place) => <Gap {...list} place={place} />}
        took={
          way
            ? (stepId) => {
                const at = way.steps.get(stepId)
                return at?.type === 'condition' ? at.took : undefined
              }
            : undefined
        }
      />
    )
  }
  return (
    <>
      {start}
      <StepList {...list} steps={draft.steps} name="" />
      {exit}
    </>
  )
}
