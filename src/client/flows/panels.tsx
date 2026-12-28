import { type ReactNode, useState } from 'react'
import {
  type DraftCondition,
  type DraftStep,
  type FlowDraft,
  type MessageOp,
  messageOps,
} from '../../worker/flows/definition'
import { keyLabel } from '../../worker/flows/key'
import { messagesBefore } from '../../worker/flows/walk'
import { messageOpLabels } from '../../worker/flows/words'
import { limits } from '../../worker/limits'
import {
  ConditionRow,
  EventPicker,
  TriggerInputs,
  WaitInputs,
} from '../rules/inputs'
import {
  type Channel,
  type Condition,
  conditionOf,
  type Kind,
  newRow,
  type Row,
  rowOf,
  type SeenEventName,
  waitOf,
  waitPresets,
  waitSecondsOf,
} from '../rules/model'
import { Button, ErrorLine, inputBase, inputLook, labelLook } from '../ui'
import { entryLabels, stepWords } from './step-words'
import { allSteps } from './tree'

/**
 * The settings of the parts that are not a message. Each keeps what is typed as
 * it is typed, starts from the draft when it opens, and hands every change on.
 */

/** The problem at one field, as the check names it. */
export type FieldError = (field: string) => string | undefined

type Common = { seenEvents: SeenEventName[]; fieldError: FieldError }

/** A stored condition in the inputs of a rule. A gap is an empty input. */
const rowFrom = ({ path = '', op = 'eq', value }: DraftCondition): Row =>
  rowOf({ path, op: op as Condition['op'], value })

export function StartPanel({
  name,
  nameError,
  draft,
  keysOn,
  onName,
  onDraft,
  seenEvents,
  hasSuggestions,
  fieldError,
}: Common & {
  name: string
  nameError: string | undefined
  draft: FlowDraft
  /** A flow can get a key here (`PREVIEW_FEATURES`). */
  keysOn: boolean
  onName: (name: string) => void
  onDraft: (change: Partial<FlowDraft>) => void
  hasSuggestions: boolean
}) {
  const { trigger, entry } = draft
  const [rows, setRows] = useState(() => trigger.conditions.map(rowFrom))
  const [again, setAgain] = useState(() =>
    draft.no_reentry_seconds === undefined
      ? { amount: '', unit: 'hours' as const }
      : waitOf(draft.no_reentry_seconds),
  )
  const entries = [
    {
      value: 'once_at_a_time',
      label: entryLabels.once_at_a_time,
      note: 'Someone who is inside is not started again until they are through.',
    },
    {
      value: 'every_time',
      label: entryLabels.every_time,
      note: 'Each event starts the flow, also for someone who is inside.',
    },
  ] as const
  return (
    <div className="space-y-5">
      <div>
        <label htmlFor="field-name" className={labelLook}>
          Name of the flow
        </label>
        <input
          id="field-name"
          value={name}
          onChange={(event) => onName(event.target.value)}
          aria-invalid={nameError ? true : undefined}
          className={inputLook}
        />
        <ErrorLine message={nameError} />
      </div>
      <TriggerInputs
        eventName={trigger.event}
        onEventName={(event) => onDraft({ trigger: { ...trigger, event } })}
        rows={rows}
        onRows={(next) => {
          setRows(next)
          onDraft({
            trigger: { ...trigger, conditions: next.map(conditionOf) },
          })
        }}
        seenEvents={seenEvents}
        hasSuggestions={hasSuggestions}
        fieldError={(field) =>
          fieldError(
            field === 'event_name' ? 'trigger.event' : `trigger.${field}`,
          )
        }
      />
      <fieldset>
        <legend className={labelLook}>How often one person starts it</legend>
        <div className="mt-1 space-y-2">
          {entries.map((option) => (
            <label key={option.value} className="flex items-start gap-2">
              <input
                type="radio"
                name="entry"
                className="mt-1"
                checked={entry === option.value}
                onChange={() => onDraft({ entry: option.value })}
              />
              <span>
                {option.label}
                <span className="block text-xs text-muted">{option.note}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {keysOn || draft.key !== undefined ? (
        <div>
          <label htmlFor="field-key" className={labelLook}>
            One run per{' '}
            <span className="font-normal text-muted">(optional)</span>
          </label>
          <input
            id="field-key"
            value={draft.key ?? ''}
            placeholder="properties.order_id"
            list={hasSuggestions ? 'flow-key-paths' : undefined}
            onChange={(event) =>
              onDraft({ key: event.target.value.trim() || undefined })
            }
            aria-invalid={fieldError('key') ? true : undefined}
            className={`${inputLook} font-mono`}
          />
          <p className="mt-2 text-xs text-muted">
            A property that says which order, booking or cart an event is about.
            Someone with two orders is then inside once for each, and an event
            that ends the flow ends it only for its own order. Every event the
            flow uses has to carry it. Empty: one run per person.
          </p>
          <ErrorLine message={fieldError('key')} />
        </div>
      ) : null}
      <div>
        <label htmlFor="field-no_reentry_seconds" className={labelLook}>
          Not again for{' '}
          <span className="font-normal text-muted">(optional)</span>
        </label>
        <WaitInputs
          id="field-no_reentry_seconds"
          unitLabel="Not again for, unit"
          amount={again.amount}
          unit={again.unit}
          presets={waitPresets.filter((preset) => preset.amount !== '0')}
          invalid={fieldError('no_reentry_seconds') != null}
          onWait={(amount, unit) => {
            setAgain({ amount, unit })
            const seconds = waitSecondsOf(amount, unit)
            onDraft({
              no_reentry_seconds:
                amount.trim() === ''
                  ? undefined
                  : // Text that is no number is a problem, not "off".
                    typeof seconds === 'number'
                    ? seconds
                    : 0,
            })
          }}
        />
        <p className="mt-2 text-xs text-muted">
          Someone who entered cannot enter again for this long, counted from
          when they came in. 1 minute to {limits.noReentrySeconds.max / 86_400}{' '}
          days. Empty: they can enter again at once.
          {draft.key
            ? ` It counts for each ${keyLabel(draft.key)} by itself: another one starts the flow at once.`
            : null}
        </p>
        <ErrorLine message={fieldError('no_reentry_seconds')} />
      </div>
      <HoldoutInputs
        draft={draft}
        onDraft={onDraft}
        seenEvents={seenEvents}
        fieldError={fieldError}
      />
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-1"
          checked={draft.not_counted === true}
          onChange={(event) =>
            onDraft({ not_counted: event.target.checked || undefined })
          }
        />
        <span>
          Leave this flow out of the message cap
          <span className="block text-xs text-muted">
            Its messages then do not count for the cap in Settings, and the cap
            does not stop them. For messages people need, like an order update.
          </span>
        </span>
      </label>
    </div>
  )
}

/** Whom the flow holds out, and the goal both sides are counted by. */
function HoldoutInputs({
  draft: { goal, holdout_percent, key },
  onDraft,
  seenEvents,
  fieldError,
}: Common & {
  draft: FlowDraft
  onDraft: (change: Partial<FlowDraft>) => void
}) {
  const [percent, setPercent] = useState(String(holdout_percent ?? ''))
  // Kept while the event is chosen again.
  const [days, setDays] = useState(String(goal ? (goal.days ?? '') : 7))
  const daysOf = (text: string) => (text.trim() === '' ? null : Number(text))
  const { min, max } = limits.holdoutPercent
  return (
    <>
      <div>
        <label htmlFor="field-holdout_percent" className={labelLook}>
          Hold out, percent{' '}
          <span className="font-normal text-muted">(optional)</span>
        </label>
        <input
          id="field-holdout_percent"
          type="number"
          min={min}
          max={max}
          value={percent}
          onChange={(event) => {
            const text = event.target.value
            setPercent(text)
            onDraft({ holdout_percent: Number(text) || undefined })
          }}
          aria-invalid={fieldError('holdout_percent') ? true : undefined}
          className={inputLook}
        />
        <p className="mt-2 text-xs text-muted">
          So many of a hundred people who would enter get nothing, so you can
          compare the others with them. The same person is always on the same
          side, and a higher number keeps everyone who was held out. {min} to{' '}
          {max}. Empty: nobody.
        </p>
        <ErrorLine message={fieldError('holdout_percent')} />
      </div>
      <div>
        <label htmlFor="field-goal.event" className={labelLook}>
          Goal <span className="font-normal text-muted">(optional)</span>
        </label>
        <EventPicker
          id="field-goal.event"
          value={goal?.event ?? ''}
          seenEvents={seenEvents}
          placeholder="order_paid"
          emptyLabel="No goal"
          invalid={fieldError('goal.event') != null}
          onChange={(event) =>
            onDraft({
              goal: event.trim() ? { event, days: daysOf(days) } : undefined,
            })
          }
        />
        <p className="mt-2 text-xs text-muted">
          What the flow is there for. People then shows how many did it, of
          those who entered and of those held out. It changes nothing in who
          gets what.
          {key
            ? ` It counts for each ${keyLabel(key)} by itself, so the event has to carry it.`
            : null}
        </p>
        <ErrorLine message={fieldError('goal.event')} />
        {goal ? (
          <div className="mt-3">
            <label htmlFor="field-goal.days" className={labelLook}>
              Days to do it ({limits.goalDays.min} to {limits.goalDays.max})
            </label>
            <input
              id="field-goal.days"
              type="number"
              min={limits.goalDays.min}
              max={limits.goalDays.max}
              value={days}
              onChange={(event) => {
                setDays(event.target.value)
                onDraft({
                  goal: { ...goal, days: daysOf(event.target.value) },
                })
              }}
              aria-invalid={fieldError('goal.days') ? true : undefined}
              className={inputLook}
            />
            <ErrorLine message={fieldError('goal.days')} />
          </div>
        ) : null}
      </div>
    </>
  )
}

export function ExitPanel({
  names,
  onNames,
  seenEvents,
  fieldError,
}: Common & {
  names: string[]
  onNames: (names: string[]) => void
}) {
  // A key per row, so removing one leaves the others' inputs alone.
  const [rows, setRows] = useState(() =>
    names.map((name, key) => ({ key, name })),
  )
  const [nextKey, setNextKey] = useState(names.length)
  const change = (next: typeof rows) => {
    setRows(next)
    onNames(next.map((row) => row.name))
  }
  return (
    <div className="space-y-4">
      <p className="text-muted">
        When one of these events arrives for a person, they leave the flow at
        once and get nothing more from it.
      </p>
      {rows.map((row, index) => (
        <div key={row.key}>
          <label htmlFor={`field-exit_events.${index}`} className={labelLook}>
            {index === 0 ? 'Leave when' : 'Or when'}
          </label>
          <EventPicker
            id={`field-exit_events.${index}`}
            value={row.name}
            seenEvents={seenEvents}
            placeholder="order_paid"
            emptyLabel="Choose an event"
            invalid={fieldError(`exit_events.${index}`) != null}
            onChange={(name) =>
              change(
                rows.map((one) =>
                  one.key === row.key ? { ...one, name } : one,
                ),
              )
            }
          />
          <ErrorLine message={fieldError(`exit_events.${index}`)} />
          <div className="mt-2">
            <Button
              variant="quiet"
              onClick={() => change(rows.filter((one) => one.key !== row.key))}
            >
              Remove event {index + 1}
            </Button>
          </div>
        </div>
      ))}
      <Button
        variant="quiet"
        disabled={rows.length >= limits.exitEventsPerFlow}
        onClick={() => {
          change([...rows, { key: nextKey, name: '' }])
          setNextKey(nextKey + 1)
        }}
      >
        Add an event
      </Button>
      <ErrorLine message={fieldError('exit_events')} />
    </div>
  )
}

export function WaitPanel({
  step,
  onChange,
  fieldError,
}: {
  step: DraftStep & { type: 'wait' }
  onChange: (step: DraftStep) => void
  fieldError: FieldError
}) {
  const [wait, setWait] = useState(() =>
    step.seconds === null
      ? { amount: '', unit: 'hours' as const }
      : waitOf(step.seconds),
  )
  return (
    <div>
      <label htmlFor="field-wait_seconds" className={labelLook}>
        Wait
      </label>
      <WaitInputs
        amount={wait.amount}
        unit={wait.unit}
        presets={waitPresets.filter((preset) => preset.amount !== '0')}
        invalid={fieldError('seconds') != null}
        onWait={(amount, unit) => {
          setWait({ amount, unit })
          const seconds =
            amount.trim() === '' ? null : waitSecondsOf(amount, unit)
          // Text that is no number is a gap until it is one.
          onChange({
            ...step,
            seconds: typeof seconds === 'number' ? seconds : null,
          })
        }}
      />
      <p className="mt-2 text-xs text-muted">
        All waits on one way through the flow add up to at most{' '}
        {limits.pathWaitSeconds / 86_400} days. An event that ends the flow also
        ends the wait.
      </p>
      <ErrorLine message={fieldError('seconds')} />
    </div>
  )
}

/** One entry of a condition step: a value, an event since entering, a message of the flow, or a medium. */
type Entry = { key: number } & (
  | { row: Row }
  | { event: string; op: 'happened' | 'not_happened' }
  | { message: string; op: MessageOp }
  | { medium: string; transactional: boolean }
)

function entryFrom(condition: DraftCondition, key: number): Entry {
  const { event, message, medium, op } = condition
  if (event !== undefined) {
    return {
      key,
      event,
      op: op === 'not_happened' ? 'not_happened' : 'happened',
    }
  }
  if (message !== undefined) {
    return { key, message, op: messageOps.find((one) => one === op) ?? 'sent' }
  }
  return medium === undefined
    ? { key, row: rowFrom(condition) }
    : { key, medium, transactional: condition.transactional === true }
}

function conditionFrom(entry: Entry): DraftCondition {
  if ('row' in entry) return conditionOf(entry.row)
  if ('event' in entry) return { event: entry.event, op: entry.op }
  if ('message' in entry) return { message: entry.message, op: entry.op }
  return {
    medium: entry.medium,
    op: 'reachable',
    ...(entry.transactional ? { transactional: true } : {}),
  }
}

/** The settings of an entry that is no value: its first choice, a second one, and Remove. */
function EntryRow({
  label,
  htmlFor,
  first,
  second,
  error,
  onRemove,
}: {
  label: string
  htmlFor: string
  first: ReactNode
  second: ReactNode
  error: string | undefined
  onRemove: () => void
}) {
  return (
    <li>
      <label htmlFor={htmlFor} className={labelLook}>
        {label}
      </label>
      {first}
      <div className="mt-2 flex flex-wrap gap-2">
        {second}
        <Button variant="quiet" onClick={onRemove}>
          Remove
        </Button>
      </div>
      <ErrorLine message={error} />
    </li>
  )
}

export function ConditionPanel({
  step,
  onChange,
  seenEvents,
  hasSuggestions,
  fieldError,
  draft,
  channels,
  kinds,
  asksMessages,
}: Common & {
  step: DraftStep & { type: 'condition' }
  onChange: (step: DraftStep) => void
  hasSuggestions: boolean
  draft: FlowDraft
  channels: Channel[]
  kinds: Kind[]
  /** A message of the flow and a medium can be asked for here (`PREVIEW_FEATURES`). */
  asksMessages: boolean
}) {
  const [entries, setEntries] = useState(() => step.all.map(entryFrom))
  const [nextKey, setNextKey] = useState(step.all.length)
  const change = (next: Entry[]) => {
    setEntries(next)
    onChange({
      ...step,
      all: next.map(conditionFrom),
    })
  }
  const put = (next: Entry) =>
    change(entries.map((one) => (one.key === next.key ? next : one)))
  const add = (condition: DraftCondition) => {
    change([...entries, entryFrom(condition, nextKey)])
    setNextKey(nextKey + 1)
  }
  const passed = messagesBefore(draft.steps).get(step.id)?.passed
  const earlier = allSteps(draft.steps).flatMap((one, index) =>
    passed?.has(one.id)
      ? [
          {
            id: one.id,
            label: `Step ${index + 1}: ${stepWords(one, channels, kinds, draft.steps).title}`,
          },
        ]
      : [],
  )
  const mediums = [
    ...new Set(
      kinds.flatMap((one) => (one.recipientTrait ? [one.medium] : [])),
    ),
  ]
  const full = entries.length >= limits.conditionsPerRule
  /** What one entry that is no value shows. */
  function partsOf(entry: Exclude<Entry, { row: Row }>, index: number) {
    const id = `field-all.${index}`
    const invalid = fieldError(`all.${index}`) != null
    const name = `Condition ${index + 1}`
    if ('event' in entry) {
      return {
        label: `${name}: this event`,
        first: (
          <EventPicker
            id={id}
            value={entry.event}
            seenEvents={seenEvents}
            placeholder="app_opened"
            emptyLabel="Choose an event"
            invalid={invalid}
            onChange={(event) => put({ ...entry, event })}
          />
        ),
        second: (
          <select
            aria-label={`${name}: happened or not`}
            value={entry.op}
            onChange={(event) =>
              put({
                ...entry,
                op:
                  event.target.value === 'happened'
                    ? 'happened'
                    : 'not_happened',
              })
            }
            className={inputBase}
          >
            <option value="happened">has happened since entering</option>
            <option value="not_happened">
              has not happened since entering
            </option>
          </select>
        ),
      }
    }
    if ('message' in entry) {
      return {
        label: `${name}: this message`,
        first: (
          <select
            id={id}
            value={entry.message}
            aria-invalid={invalid ? true : undefined}
            onChange={(event) => put({ ...entry, message: event.target.value })}
            className={inputLook}
          >
            <option value="">Choose a message before this step</option>
            {entry.message === '' ||
            earlier.some((one) => one.id === entry.message) ? null : (
              <option value={entry.message}>Not on every way here</option>
            )}
            {earlier.map((one) => (
              <option key={one.id} value={one.id}>
                {one.label}
              </option>
            ))}
          </select>
        ),
        second: (
          <select
            aria-label={`${name}: what became of it`}
            value={entry.op}
            onChange={(event) =>
              put({ ...entry, op: event.target.value as MessageOp })
            }
            className={inputBase}
          >
            {messageOpLabels.map(({ op, label }) => (
              <option key={op} value={op}>
                {label}
              </option>
            ))}
          </select>
        ),
      }
    }
    return {
      label: `${name}: can be reached on`,
      first: (
        <select
          id={id}
          value={entry.medium}
          aria-invalid={invalid ? true : undefined}
          onChange={(event) => put({ ...entry, medium: event.target.value })}
          className={inputLook}
        >
          <option value="">Choose where</option>
          {entry.medium === '' || mediums.includes(entry.medium) ? null : (
            <option value={entry.medium}>{entry.medium}</option>
          )}
          {mediums.map((medium) => (
            <option key={medium} value={medium}>
              {medium}
            </option>
          ))}
        </select>
      ),
      second: (
        <select
          aria-label={`${name}: kind of message`}
          value={entry.transactional ? 'transactional' : 'marketing'}
          onChange={(event) =>
            put({
              ...entry,
              transactional: event.target.value === 'transactional',
            })
          }
          className={inputBase}
        >
          <option value="marketing">with a marketing message</option>
          <option value="transactional">with a transactional message</option>
        </select>
      ),
    }
  }
  return (
    <div className="space-y-4">
      <p className="text-muted">
        People for whom all of this holds go to Yes, everyone else to No. Both
        then go on with the next step below.
      </p>
      <ul className="space-y-4">
        {entries.map((entry, index) =>
          'row' in entry ? (
            <ConditionRow
              key={entry.key}
              row={entry.row}
              index={index}
              hasSuggestions={hasSuggestions}
              error={fieldError(`all.${index}`)}
              onChange={(row) => put({ key: entry.key, row })}
              onRemove={() =>
                change(entries.filter((one) => one.key !== entry.key))
              }
            />
          ) : (
            <EntryRow
              key={entry.key}
              htmlFor={`field-all.${index}`}
              error={fieldError(`all.${index}`)}
              onRemove={() =>
                change(entries.filter((one) => one.key !== entry.key))
              }
              {...partsOf(entry, index)}
            />
          ),
        )}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="quiet"
          disabled={full}
          onClick={() => add(conditionOf(newRow()))}
        >
          Check a value
        </Button>
        <Button
          variant="quiet"
          disabled={full}
          onClick={() => add({ event: '', op: 'happened' })}
        >
          Check an event
        </Button>
        {asksMessages ? (
          <>
            <Button
              variant="quiet"
              disabled={full}
              onClick={() =>
                add({ message: earlier.at(-1)?.id ?? '', op: 'not_sent' })
              }
            >
              A message in this flow…
            </Button>
            <Button
              variant="quiet"
              disabled={full}
              onClick={() => add({ medium: '', op: 'reachable' })}
            >
              Can be reached on…
            </Button>
          </>
        ) : null}
      </div>
      <p className="text-xs text-muted">
        A value is a property of the event that started the flow (
        <code className="font-mono">properties.cart_value</code>) or one of the
        person's traits now (<code className="font-mono">traits.plan</code>).
      </p>
      {entries.some((one) => 'message' in one) ? (
        <p className="text-xs text-muted">
          "Was not sent" holds when the message was skipped, failed, or has not
          gone out yet. One that has not gone out yet is then stopped, so nobody
          gets both. One that may have been sent counts as sent.
        </p>
      ) : null}
      <ErrorLine message={fieldError('all')} />
    </div>
  )
}
