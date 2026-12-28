import { keepPreviousData, useQueries, useQuery } from '@tanstack/react-query'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useNavigate, useSearchParams } from 'react-router'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { useCopyBlock } from '../agent-key'
import { ApiError, api, unwrap } from '../api'
import {
  ChangedByOther,
  conflictOf,
  EditConflict,
  useReadAgain,
} from '../changes'
import { messageProblem, templatesQuery } from '../message-editor'
import { useFlowKeyOn, useMessageConditionsOn } from '../pages/Product'
import {
  type Channel,
  type Kind,
  pausedNote,
  type SeenEventName,
} from '../rules/model'
import { usePreview } from '../rules/preview'
import {
  Button,
  Callout,
  cardLook,
  Drawer,
  ErrorLine,
  errorFor,
  PageHeader,
  RowMenu,
  StatusBadge,
  Tabs,
} from '../ui'
import { UnsavedGuard } from '../unsaved'
import { type Autosave, useAutosave } from './autosave'
import { useCopyFlow } from './copy'
import { ruleWaits, useLive } from './live'
import { MessagePanel } from './message-panel'
import {
  agentTaskOf,
  checkQuery,
  type Flow,
  flowPath,
  flowQuery,
  newStep,
  type Problem,
  people,
  ruleMessages,
  stateOf,
  useWide,
} from './model'
import {
  ConditionPanel,
  ExitPanel,
  type FieldError,
  StartPanel,
  WaitPanel,
} from './panels'
import { FlowPeople } from './people'
import { exitPart, type Open, Steps, startPart, testPart } from './steps'
import {
  allSteps,
  findStep,
  insertStep,
  moveBy,
  moveTo,
  type Place,
  removeStep,
  replaceStep,
} from './tree'
import { TestPanel, type Tried } from './try'
import { LookSwitch, sideBySide, useLook } from './visual'

/** Where a problem is shown: on its step, at the start, or at what ends the flow early. */
function partOf({
  step_id,
  field = '',
}: Pick<Problem, 'step_id'> & { field?: string }): string {
  if (step_id !== null) return step_id
  return field.startsWith('exit_events') ? exitPart : startPart
}

function SaveState({ auto }: { auto: Autosave }) {
  const waiting = auto.saving || (auto.dirty && !auto.error)
  return (
    <span role="status" className={auto.error && !waiting ? 'text-bad' : ''}>
      {waiting ? 'Saving…' : auto.error ? 'Not saved' : 'Saved'}
    </span>
  )
}

/** Why it is not saved, and how it gets saved. */
function SaveProblem({
  productId,
  flowId,
  auto,
}: {
  productId: string
  flowId: string
  auto: Autosave
}) {
  const readAgain = useReadAgain()
  if (!auto.error) return null
  if (conflictOf(auto.error)) {
    return (
      <EditConflict
        what="flow"
        error={auto.error}
        onLoad={async () =>
          auto.load(await readAgain(flowQuery(productId, flowId)))
        }
        onKeep={(revision) => void auto.keepMine(revision)}
      />
    )
  }
  return (
    <Callout
      tone="bad"
      role="alert"
      action={
        <Button
          variant="quiet"
          disabled={auto.saving}
          onClick={() => void auto.flush()}
        >
          Try again
        </Button>
      }
    >
      Not saved.{' '}
      {auto.error instanceof ApiError
        ? auto.error.message
        : 'Catalyst could not be reached. What you changed is still here.'}
    </Callout>
  )
}

/** The settings of a part, beside the steps. Escape goes back to the part. */
function SidePanel({
  title,
  onLeave,
  children,
}: {
  title: string
  onLeave: () => void
  children: ReactNode
}) {
  return (
    <section
      aria-label="Settings"
      onKeyDown={(event) => {
        // A menu or dialog that is open closes itself with it.
        if (event.key === 'Escape' && !event.defaultPrevented) onLeave()
      }}
      className={`${cardLook} sticky top-18 max-h-[calc(100dvh-6rem)] min-w-0 space-y-4 overflow-y-auto p-5`}
    >
      <h2
        id="panel-title"
        tabIndex={-1}
        className="rounded-sm text-base font-semibold [overflow-wrap:anywhere]"
      >
        {title}
      </h2>
      {children}
    </section>
  )
}

/** What gets the focus after the steps have changed. */
type Focus = { part: string; at: 'card' | 'menu' | 'settings' }

function focusOn({ part, at }: Focus) {
  const card = document.querySelector(`[data-part="${CSS.escape(part)}"]`)
  const target =
    at === 'settings'
      ? document.getElementById('panel-title')
      : card?.querySelector<HTMLElement>(
          at === 'menu' ? '[aria-haspopup="menu"]' : 'button',
        )
  target?.focus()
}

export function FlowBuilder({
  productId,
  flow,
  channels,
  kinds,
  seenEvents,
}: {
  productId: string
  flow: Flow
  channels: Channel[]
  kinds: Kind[]
  seenEvents: SeenEventName[]
}) {
  const navigate = useNavigate()
  const wide = useWide()
  const copyBlock = useCopyBlock(productId)
  const asksMessages = useMessageConditionsOn()
  const keysOn = useFlowKeyOn()
  const { look, choose } = useLook()
  const auto = useAutosave(productId, flow)
  const { name, draft } = auto
  // A link may name the part to open: the step of a message, or Test.
  const [params, setParams] = useSearchParams()
  const [open, setOpen] = useState<Open>(() => {
    const asked = params.get('step')
    const known =
      asked !== null &&
      ([startPart, exitPart, testPart].includes(asked) ||
        findStep(draft.steps, asked) !== null)
    return known ? asked : wide ? startPart : null
  })
  const [tried, setTried] = useState<Tried | null>(null)
  const [refused, setRefused] = useState<{
    revision: number
    problems: Problem[]
  } | null>(null)
  const [said, setSaid] = useState('')
  const [gone, setGone] = useState(false)

  const focus = useRef<Focus | null>(null)
  useEffect(() => {
    if (!focus.current) return
    focusOn(focus.current)
    focus.current = null
  })

  // What is wrong: the server's check of what is stored, and the templates this screen holds.
  const check = useQuery({
    ...checkQuery(productId, flow.id, auto.revision),
    placeholderData: keepPreviousData,
  })
  const steps = allSteps(draft.steps)
  const kindOf = (channelId: string | null) => {
    const channel = channels.find((one) => one.id === channelId)
    return kinds.find((one) => one.kind === channel?.kind)
  }
  const withTemplates = channels.filter(
    (channel) =>
      kindOf(channel.id)?.templates &&
      steps.some(
        (step) => step.type === 'message' && step.channel_id === channel.id,
      ),
  )
  const templateLists = useQueries({
    queries: withTemplates.map((channel) =>
      templatesQuery(productId, channel.id),
    ),
  })
  const found = [
    ...(check.data?.problems ?? []),
    ...(refused?.revision === auto.revision && !auto.dirty
      ? refused.problems
      : []),
  ]
  const ofTemplates = steps.flatMap((step): Problem[] => {
    if (step.type !== 'message') return []
    const at = withTemplates.findIndex((one) => one.id === step.channel_id)
    const fields = kindOf(step.channel_id)?.messageFields
    if (at < 0 || !fields) return []
    const problem = messageProblem(
      templateLists[at]?.data,
      fields,
      step.message,
      true,
      step.transactional,
    )
    return problem
      ? [{ step_id: step.id, field: problem.name, message: problem.message }]
      : []
  })
  // A template that is wrong or not chosen says more than its empty fields do.
  const byTemplate = new Set(ofTemplates.map((problem) => problem.step_id))
  const shown = [
    ...found.filter(
      ({ step_id, field }) =>
        step_id === null ||
        (steps.some((step) => step.id === step_id) &&
          !(byTemplate.has(step_id) && field.startsWith('message.'))),
    ),
    ...ofTemplates,
  ]
  const problemsOf = (part: string) => [
    ...new Set(
      shown
        .filter((problem) => partOf(problem) === part)
        .map((problem) => problem.message),
    ),
  ]
  const errorsOf =
    (stepId: string | null): FieldError =>
    (field) =>
      shown.find(
        (problem) => problem.step_id === stepId && problem.field === field,
      )?.message

  const setDraft = (next: Partial<FlowDraft>) =>
    auto.change((form) => ({ ...form, draft: { ...form.draft, ...next } }))
  const changeStep = (step: DraftStep) =>
    auto.change((form) => ({
      ...form,
      draft: { ...form.draft, steps: replaceStep(form.draft.steps, step) },
    }))

  function show(part: string) {
    setOpen(part)
    if (wide) focus.current = { part, at: 'settings' }
  }
  function leave() {
    if (open === null) return
    const card: Focus = { part: open, at: 'card' }
    // Beside the steps the settings stay; over them they close first.
    if (wide) return focusOn(card)
    focus.current = card
    setOpen(null)
  }
  /** Says where a step went, and keeps the keyboard on it. */
  function moved(id: string, next: DraftStep[]) {
    const all = allSteps(next)
    setDraft({ steps: next })
    setSaid(
      `Now step ${all.findIndex((step) => step.id === id) + 1} of ${all.length}.`,
    )
    focus.current = { part: id, at: 'menu' }
  }
  const actions = {
    onOpen: show,
    onInsert: (place: Place, type: DraftStep['type']) => {
      const step = newStep(type, channels)
      setDraft({ steps: insertStep(draft.steps, place, step) })
      show(step.id)
    },
    onMove: (id: string, by: -1 | 1) => {
      const next = moveBy(draft.steps, id, by)
      if (next) moved(id, next)
    },
    onDrop: (id: string, place: Place) =>
      moved(id, moveTo(draft.steps, id, place)),
    onRemove: (id: string) => {
      const next = removeStep(draft.steps, id)
      const left = allSteps(next)
      const near =
        left[steps.findIndex((step) => step.id === id)] ?? left.at(-1)
      setDraft({ steps: next })
      setSaid('Step removed.')
      if (
        open !== null &&
        findStep(draft.steps, open) &&
        !findStep(next, open)
      ) {
        setOpen(wide ? startPart : null)
      }
      focus.current = { part: near?.id ?? startPart, at: 'card' }
    },
  }

  const live = useLive({
    productId,
    flow,
    auto,
    problems: ofTemplates,
    onProblems: (revision, problems) => {
      setRefused({ revision, problems })
      const [first] = problems
      if (first) show(partOf(first))
    },
    onDeleted: () => {
      flushSync(() => setGone(true))
      navigate(flowPath(productId), { replace: true })
    },
  })

  const copying = useCopyFlow({
    productId,
    flowId: flow.id,
    name: name.trim() || 'this flow',
    auto,
  })
  // Who is where, which only a flow that was turned on can say.
  const view =
    params.get('view') === 'people' && flow.live_version !== null
      ? 'people'
      : 'steps'
  const setView = (next: 'people' | 'steps') =>
    setParams(next === 'people' ? { view: next } : {}, { replace: true })

  async function test(eventId: string) {
    if (!(await auto.flush())) {
      throw new ApiError(
        0,
        'not_saved',
        'The flow could not be saved, so it was not tested.',
      )
    }
    setTried(
      (await unwrap(
        api.products[':id'].flows[':flowId'].test.$post({
          param: { id: productId, flowId: flow.id },
          json: { event_id: eventId },
        }),
      )) as Tried,
    )
  }
  // Of the flow as it is on the screen, or not shown at all.
  const now =
    tried && tried.revision === auto.revision && !auto.dirty ? tried : null
  const way = now && {
    stops: now.stops.map((stop) => stop.sentence),
    steps: new Map(now.path.map((at) => [at.step_id, at])),
  }

  // The paths a condition can look at, from the last event of the trigger's name.
  const latest = usePreview(
    productId,
    draft.trigger.event,
    channels[0]?.id ?? '',
    {},
  ).data
  const paths = [
    ...Object.keys(latest?.event?.properties ?? {}).map(
      (key) => `properties.${key}`,
    ),
    ...Object.keys(latest?.user?.traits ?? {}).map((key) => `traits.${key}`),
  ]

  function settingsOf(part: string): { title: string; body: ReactNode } | null {
    const inputs = { seenEvents, hasSuggestions: paths.length > 0 }
    if (part === testPart) {
      return {
        title: 'Test',
        body: (
          <TestPanel
            productId={productId}
            flowId={flow.id}
            eventName={draft.trigger.event.trim()}
            steps={draft.steps}
            kinds={kinds}
            tried={now}
            onTest={test}
            onShow={wide ? undefined : leave}
          />
        ),
      }
    }
    if (part === startPart) {
      return {
        title: 'What starts it',
        body: (
          <StartPanel
            {...inputs}
            name={name}
            nameError={errorFor(auto.error, 'name')}
            draft={draft}
            keysOn={keysOn}
            onName={(next) => auto.change((form) => ({ ...form, name: next }))}
            onDraft={setDraft}
            fieldError={errorsOf(null)}
          />
        ),
      }
    }
    if (part === exitPart) {
      return {
        title: 'What ends it early',
        body: (
          <ExitPanel
            seenEvents={seenEvents}
            names={draft.exit_events}
            onNames={(exit_events) => setDraft({ exit_events })}
            fieldError={errorsOf(null)}
          />
        ),
      }
    }
    const step = findStep(draft.steps, part)
    if (!step) return null
    const number = steps.findIndex((one) => one.id === step.id) + 1
    const common = { onChange: changeStep, fieldError: errorsOf(step.id) }
    switch (step.type) {
      case 'wait':
        return {
          title: `Step ${number}: Wait`,
          body: <WaitPanel {...common} step={step} />,
        }
      case 'condition':
        return {
          title: `Step ${number}: Condition`,
          body: (
            <ConditionPanel
              {...common}
              {...inputs}
              step={step}
              draft={draft}
              channels={channels}
              kinds={kinds}
              asksMessages={asksMessages}
            />
          ),
        }
      case 'message':
        return {
          title: `Step ${number}: Message`,
          body: (
            <MessagePanel
              {...common}
              productId={productId}
              eventName={draft.trigger.event.trim()}
              step={step}
              channels={channels}
              kinds={kinds}
            />
          ),
        }
      case 'end':
        return {
          title: `Step ${number}: End`,
          body: (
            <p className="text-muted">
              People who come here leave the flow. Without it they leave after
              the last step.
            </p>
          ),
        }
    }
  }
  const settings = open === null ? null : settingsOf(open)
  // What a panel keeps while it is typed belongs to one part, and to one filling of the form.
  const body = settings && (
    <div key={`${open} ${auto.fills}`}>{settings.body}</div>
  )

  const state = stateOf({
    status: flow.status,
    unpublished_changes: flow.unpublished_changes || auto.dirty,
  })
  const isOn = flow.status === 'on'
  const paused = flow.paused_at !== null
  const canPublish = !isOn || flow.unpublished_changes || auto.dirty
  const count = flow.people_inside
  const { replaces } = flow
  const ruleWaiting = ruleMessages(flow)
  const { changedBy } = auto
  // Said at the top, and in the settings when they cover it.
  const notices = (
    <>
      <SaveProblem productId={productId} flowId={flow.id} auto={auto} />
      {check.isError ? (
        <Callout
          tone="bad"
          role="alert"
          action={
            <Button
              variant="quiet"
              disabled={check.isFetching}
              onClick={() => void check.refetch()}
            >
              Try again
            </Button>
          }
        >
          Not checked, so what is missing or wrong may not be marked.{' '}
          {check.error instanceof ApiError
            ? check.error.message
            : 'Catalyst could not be reached.'}
        </Callout>
      ) : null}
      {changedBy ? (
        <ChangedByOther what="flow" change={changedBy} onSeen={auto.seen} />
      ) : null}
    </>
  )

  const editor = (
    <div className="space-y-4">
      {now ? (
        <Callout
          tone="idle"
          action={
            <Button variant="quiet" onClick={() => setTried(null)}>
              Hide the path
            </Button>
          }
        >
          The steps show the way {now.event.user_id} goes, as if every wait were
          over.
        </Callout>
      ) : null}
      <div className={sideBySide[look]}>
        <div className="min-w-0">
          <LookSwitch look={look} onChoose={choose} />
          <Steps
            look={look}
            draft={draft}
            channels={channels}
            kinds={kinds}
            open={settings ? open : null}
            way={way}
            problemsOf={problemsOf}
            warningsOf={(part) =>
              (check.data?.warnings ?? [])
                .filter((warning) => partOf(warning) === part)
                .map((warning) => warning.message)
            }
            {...actions}
          />
        </div>
        {wide ? (
          <SidePanel title={settings?.title ?? 'Settings'} onLeave={leave}>
            {body ?? (
              <p className="text-muted">Choose a step to see its settings.</p>
            )}
          </SidePanel>
        ) : null}
      </div>
      {!wide && settings ? (
        <Drawer title={settings.title} onClose={leave}>
          <p className="text-xs text-muted">
            <SaveState auto={auto} />
          </p>
          {notices}
          {body}
        </Drawer>
      ) : null}
    </div>
  )

  return (
    <section className="space-y-4">
      <UnsavedGuard dirty={auto.dirty && !gone} save={auto.flush} />
      {live.dialog}
      {copying.dialog}
      {paths.length > 0 ? (
        <>
          <datalist id="rule-condition-paths">
            {paths.map((path) => (
              <option key={path} value={path} />
            ))}
          </datalist>
          <datalist id="flow-key-paths">
            {paths
              .filter((path) => path.startsWith('properties.'))
              .map((path) => (
                <option key={path} value={path} />
              ))}
          </datalist>
        </>
      ) : null}
      <PageHeader
        title={name.trim() || 'Flow without a name'}
        actions={
          <>
            <Button
              variant="quiet"
              onClick={() => {
                if (view === 'people') setView('steps')
                show(testPart)
              }}
            >
              Test
            </Button>
            <Button
              variant="quiet"
              onClick={() =>
                copyBlock(
                  agentTaskOf(
                    productId,
                    { id: flow.id, name, draft },
                    channels,
                    kinds,
                  ),
                )
              }
            >
              Copy for agent
            </Button>
            {isOn ? (
              <Button
                variant="quiet"
                disabled={live.busy}
                onClick={live.turnOff}
              >
                Turn off
              </Button>
            ) : null}
            {canPublish ? (
              <Button disabled={live.busy} onClick={live.publish}>
                {isOn ? 'Publish changes' : 'Turn on'}
              </Button>
            ) : null}
            <RowMenu
              of={name.trim() || 'this flow'}
              items={[
                ...(isOn || flow.status === 'finishing'
                  ? [
                      {
                        label: paused ? 'Resume' : 'Pause',
                        disabled: live.busy,
                        onSelect: live.pause,
                      },
                    ]
                  : []),
                copying.item,
                {
                  label: 'Delete',
                  disabled: live.busy,
                  onSelect: live.remove,
                },
              ]}
            />
          </>
        }
      >
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
          {paused ? <StatusBadge tone="warn">Paused</StatusBadge> : null}
          {shown.length > 0 ? (
            <StatusBadge tone="bad">Has a problem</StatusBadge>
          ) : null}
          {flow.live_version === null ? null : (
            <span>{people(count)} inside</span>
          )}
          <SaveState auto={auto} />
        </span>
      </PageHeader>
      <p aria-live="polite" className="sr-only">
        {said}
      </p>
      {notices}
      <ErrorLine message={live.error ? sentenceOf(live.error) : undefined} />
      <ErrorLine
        message={copying.error ? sentenceOf(copying.error) : undefined}
      />
      {live.warnings.map((warning) => (
        <Callout key={warning} tone="warn" role="status">
          {warning}
        </Callout>
      ))}
      {paused ? (
        <Callout
          tone="warn"
          action={
            <Button variant="quiet" disabled={live.busy} onClick={live.pause}>
              Resume
            </Button>
          }
        >
          This flow is paused. {pausedNote} People still enter and go on.
        </Callout>
      ) : null}
      {flow.status === 'finishing' ? (
        <Callout
          tone="warn"
          action={
            count + ruleWaiting > 0 ? (
              <Button
                variant="quiet"
                disabled={live.busy}
                onClick={live.stopAll}
              >
                Stop everyone now
              </Button>
            ) : null
          }
        >
          Nobody new enters.{' '}
          {count > 0
            ? `${people(count)} inside ${count === 1 ? 'is' : 'are'} still on the way through. The flow is off after that.`
            : 'The last messages are still being sent. The flow is off after that.'}
        </Callout>
      ) : null}
      {replaces && !replaces.retired ? (
        <Callout tone="idle">
          Made from the rule "{replaces.name}", which goes on as it is. When you
          turn this flow on, it takes over from the rule.
        </Callout>
      ) : null}
      {replaces && ruleWaiting > 0 ? (
        <Callout tone="idle">
          This flow took over from the rule "{replaces.name}".{' '}
          {ruleWaits(ruleWaiting, replaces.name)}
        </Callout>
      ) : null}
      {flow.live_version === null ? (
        editor
      ) : (
        <Tabs
          label="What to see of the flow"
          tabs={[
            { id: 'steps', label: 'Steps' },
            { id: 'people', label: 'People' },
          ]}
          selected={view}
          onSelect={setView}
        >
          {view === 'people' ? (
            <FlowPeople
              productId={productId}
              flowId={flow.id}
              channels={channels}
              kinds={kinds}
              look={look}
              onLook={choose}
            />
          ) : (
            editor
          )}
        </Tabs>
      )}
    </section>
  )
}

function sentenceOf(error: Error): string {
  return error instanceof ApiError
    ? error.message
    : 'Something went wrong. Try again in a moment.'
}
