import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { keyLabel, type RunKey, runKeyWords } from '../../worker/flows/key'
import { conditionText, durationLabel } from '../../worker/flows/words'
import { api, live, unwrap } from '../api'
import { HeldList, useLiveList } from '../live-list'
import { personPath } from '../paths'
import type { Channel, Kind } from '../rules/model'
import {
  Button,
  type Column,
  cardLook,
  Drawer,
  ErrorState,
  formatTime,
  linkLook,
  SkeletonRows,
  Table,
} from '../ui'
import { people, useWide } from './model'
import { goalWords, stepWords } from './step-words'
import { Card, startPart } from './steps'
import { allSteps } from './tree'
import { type Look, LookSwitch, sideBySide, Visual } from './visual'

/**
 * The People view of a flow (docs/FLOWS.md, "People in a flow"): the steps as
 * they are live, how many people wait at each and passed it, and who they are.
 */

type At = {
  user_id: string
  run_id: string
  entered_at: string
  wait_ends_at: string
  version: number | null
  key: RunKey | null
}

const count = (number: number) => number.toLocaleString()

function StepPeople({
  productId,
  flowId,
  stepId,
  waits,
  liveVersion,
}: {
  productId: string
  flowId: string
  stepId: string
  /** Only a wait keeps people. */
  waits: boolean
  /** Of the others, the version is said. */
  liveVersion: number
}) {
  const list = useLiveList<At>({
    queryKey: ['flow-people', productId, flowId, stepId],
    read: async (after) => {
      const page = await unwrap(
        api.products[':id'].flows[':flowId'].people[':stepId'].$get({
          param: { id: productId, flowId, stepId },
          query: after ? { after } : {},
        }),
      )
      return { rows: page.people, next: page.next_after }
    },
    sortedBy: ({ wait_ends_at, run_id }) => [wait_ends_at, run_id],
    soonestFirst: true,
  })
  const rows = list.data?.rows ?? []
  const columns: Column<At>[] = [
    {
      label: 'Person',
      cell: (at) => (
        <>
          <Link
            to={personPath(productId, at.user_id)}
            className={`${linkLook} font-mono [overflow-wrap:anywhere]`}
          >
            {at.user_id}
          </Link>
          {at.key ? (
            <p className="[overflow-wrap:anywhere]">{runKeyWords(at.key)}</p>
          ) : null}
          <p className="text-xs text-muted">
            Came in {formatTime(at.entered_at)}
            {at.version === null || at.version === liveVersion
              ? null
              : `, on version ${at.version}`}
          </p>
        </>
      ),
    },
    {
      label: 'Wait ends',
      width: 'w-32',
      cell: (at) => formatTime(at.wait_ends_at),
    },
  ]
  return (
    <div className="space-y-3">
      {list.isPending ? <SkeletonRows /> : null}
      {list.error ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {list.data && rows.length === 0 ? (
        <p className="text-muted">
          {waits
            ? 'Nobody waits here now.'
            : 'Nobody waits here: people pass this step at once. They wait at the steps called Wait.'}
        </p>
      ) : null}
      <HeldList list={list} />
      {rows.length > 0 ? (
        <Table
          label="People at this step"
          columns={columns}
          rows={rows}
          rowKey={(at) => at.run_id}
        />
      ) : null}
      {list.hasNextPage ? (
        <Button
          variant="quiet"
          disabled={list.isFetchingNextPage}
          onClick={() => list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? 'Loading…' : 'More'}
        </Button>
      ) : null}
    </div>
  )
}

type Counted = { waiting: number; passed: number }

/** One step to look at only, with its counts. */
function PlainStep({
  step,
  counted,
  all,
  channels,
  kinds,
  open,
  onOpen,
}: {
  step: DraftStep
  counted: Counted | undefined
  all: DraftStep[]
  channels: Channel[]
  kinds: Kind[]
  open: string | null
  onOpen: (stepId: string) => void
}) {
  const { title, detail } = stepWords(step, channels, kinds, all)
  const { waiting, passed } = counted ?? { waiting: 0, passed: 0 }
  return (
    <Card
      part={step.id}
      icon={step.type}
      title={title}
      detail={detail}
      open={open === step.id}
      problems={[]}
      mark={
        <p className="mt-1">
          <span className={waiting > 0 ? 'font-medium' : 'text-muted'}>
            waiting here {count(waiting)}
          </span>
          <span className="text-muted"> · passed {count(passed)}</span>
        </p>
      }
      onOpen={onOpen}
    />
  )
}

/** The steps under each other, as `drawStep` draws each. */
function PlainSteps({
  steps,
  drawStep,
}: {
  steps: DraftStep[]
  drawStep: (step: DraftStep) => ReactNode
}) {
  return (
    <ol className="space-y-2">
      {steps.map((step) => (
        <li key={step.id} className="space-y-2">
          {drawStep(step)}
          {step.type === 'condition'
            ? (['yes', 'no'] as const).map((side) => (
                <div
                  key={side}
                  className="ml-3 border-l-2 border-line-strong pl-3 sm:ml-5"
                >
                  <p className="pb-1 text-xs font-medium text-muted">
                    {side === 'yes' ? 'Yes' : 'No'}
                    {step[side].length === 0 ? ': goes on below' : null}
                  </p>
                  <PlainSteps steps={step[side]} drawStep={drawStep} />
                </div>
              ))
            : null}
        </li>
      ))}
    </ol>
  )
}

/** How many did the goal, of those who entered and of those held out. Read once: it looks at everyone of 30 days. */
function GoalLines({
  productId,
  flowId,
  version,
  label,
}: {
  productId: string
  flowId: string
  /** Another live version may have another goal. */
  version: number
  /** The key of the flow, `null` without one. */
  label: string | null
}) {
  const view = useQuery({
    queryKey: ['flow-goal', productId, flowId, version],
    queryFn: () =>
      unwrap(
        api.products[':id'].flows[':flowId'].goal.$get({
          param: { id: productId, flowId },
        }),
      ),
  })
  if (view.isPending) return <SkeletonRows />
  if (!view.data) {
    return (
      <ErrorState message={view.error.message} onRetry={() => view.refetch()} />
    )
  }
  const { goal } = view.data
  if (!goal) return null
  const line = ({ people: all, did }: { people: number; did: number }) =>
    `${count(did)} of ${count(all)}`
  return (
    <section aria-label="Goal" className={`${cardLook} space-y-2 p-4`}>
      <h2 className="text-base font-semibold [overflow-wrap:anywhere]">
        Goal: {goalWords(goal)}
      </h2>
      <p>Entered: {line(goal.entered)} did it</p>
      <p>Held out: {line(goal.held_out)} did it</p>
      <p className="text-xs text-muted">
        {label === null ? 'People' : `Each ${label}`} since{' '}
        {formatTime(goal.since)}, counted once, from the first time. The latest
        still have time to do it.
      </p>
    </section>
  )
}

export function FlowPeople({
  productId,
  flowId,
  channels,
  kinds,
  look,
  onLook,
}: {
  productId: string
  flowId: string
  channels: Channel[]
  kinds: Kind[]
  look: Look
  onLook: (look: Look) => void
}) {
  const wide = useWide()
  const [chosen, setChosen] = useState<string | null>(null)
  const view = useQuery({
    queryKey: ['flow-people', productId, flowId],
    queryFn: () =>
      unwrap(
        api.products[':id'].flows[':flowId'].people.$get({
          param: { id: productId, flowId },
        }),
      ),
    ...live,
  })
  if (view.isPending) return <SkeletonRows />
  if (!view.data) {
    return (
      <ErrorState message={view.error.message} onRetry={() => view.refetch()} />
    )
  }
  const {
    version,
    days,
    entered,
    held_out,
    steps: counted,
    earlier,
  } = view.data
  if (!version) {
    return (
      <p className="text-muted">
        Nobody has been in this flow: it was never turned on.
      </p>
    )
  }
  // Stored without gaps, so it is a draft too.
  const definition = version.definition as unknown as FlowDraft
  const steps = allSteps(definition.steps)
  const counts = new Map(counted.map((one) => [one.step_id, one]))
  // On a wide screen someone is always listed: at the first step where people are.
  const first =
    counted.find((one) => one.waiting > 0)?.step_id ??
    earlier[0]?.step_id ??
    steps.find((step) => step.type === 'wait')?.id ??
    null
  const known = (id: string | null) =>
    steps.some((step) => step.id === id) ||
    earlier.some((one) => one.step_id === id)
  const open = known(chosen) ? chosen : wide ? first : null
  const step = steps.find((one) => one.id === open)
  const before = earlier.find((one) => one.step_id === open)
  const waitWords = (seconds: number | null) =>
    seconds === null ? 'Wait' : `Wait ${durationLabel(seconds)}`
  const title = step
    ? stepWords(step, channels, kinds, definition.steps).title
    : waitWords(before?.wait_seconds ?? null)
  const { trigger } = definition

  const start = (
    <div
      data-part={startPart}
      className="rounded-md border border-line-strong bg-card p-3"
    >
      <p className="font-medium [overflow-wrap:anywhere]">
        When {trigger.event} arrives
      </p>
      {trigger.conditions.length > 0 ? (
        <p className="text-muted [overflow-wrap:anywhere]">
          and {trigger.conditions.map(conditionText).join(' and ')}
        </p>
      ) : null}
      {definition.key ? (
        <p className="text-muted [overflow-wrap:anywhere]">
          One run per {keyLabel(definition.key)}
        </p>
      ) : null}
      <p className="mt-1 text-muted">
        came in {count(entered)}
        {definition.holdout_percent || held_out > 0
          ? ` · held out ${count(held_out)}`
          : null}
      </p>
    </div>
  )
  const drawStep = (one: DraftStep) => (
    <PlainStep
      step={one}
      counted={counts.get(one.id)}
      all={definition.steps}
      channels={channels}
      kinds={kinds}
      open={open}
      onOpen={setChosen}
    />
  )
  const body: ReactNode =
    open === null ? null : (
      <StepPeople
        key={open}
        productId={productId}
        flowId={flowId}
        stepId={open}
        waits={step === undefined || step.type === 'wait'}
        liveVersion={version.number}
      />
    )
  return (
    <div className="space-y-4">
      <p className="text-muted">
        The steps of version {version.number}, which new people get. "Passed"
        counts the last {days} days. Choose a step to see who is there.
      </p>
      {definition.goal ? (
        <GoalLines
          productId={productId}
          flowId={flowId}
          version={version.number}
          label={definition.key ? keyLabel(definition.key) : null}
        />
      ) : null}
      <div className={sideBySide[look]}>
        <div className="min-w-0 space-y-2">
          <LookSwitch look={look} onChoose={onLook} />
          {look === 'visual' ? (
            <Visual
              steps={definition.steps}
              open={open}
              start={start}
              drawStep={drawStep}
            />
          ) : (
            <>
              {start}
              <PlainSteps steps={definition.steps} drawStep={drawStep} />
            </>
          )}
          {earlier.length > 0 ? (
            <section className="space-y-2 pt-4">
              <h2 className="text-base font-semibold">
                Only in an earlier version
              </h2>
              <p className="text-muted">
                {people(earlier.reduce((sum, one) => sum + one.waiting, 0))} at
                a step that the flow no longer has.
              </p>
              <ul className="space-y-2">
                {earlier.map((one) => (
                  <li key={one.step_id}>
                    <Card
                      part={one.step_id}
                      icon="wait"
                      title={waitWords(one.wait_seconds)}
                      detail={null}
                      open={open === one.step_id}
                      problems={[]}
                      mark={
                        <p className="mt-1 font-medium">
                          waiting here {count(one.waiting)}
                        </p>
                      }
                      onOpen={setChosen}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
        {wide ? (
          <section
            aria-label="People at the step"
            className={`${cardLook} sticky top-18 max-h-[calc(100dvh-6rem)] min-w-0 space-y-4 overflow-y-auto p-5`}
          >
            <h2 className="text-base font-semibold [overflow-wrap:anywhere]">
              {open === null ? 'People' : title}
            </h2>
            {body ?? <p className="text-muted">Choose a step.</p>}
          </section>
        ) : null}
      </div>
      {!wide && body ? (
        <Drawer title={title} onClose={() => setChosen(null)}>
          {body}
        </Drawer>
      ) : null}
    </div>
  )
}
