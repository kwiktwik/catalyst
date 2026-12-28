import { useState } from 'react'
import type {
  DraftCondition,
  DraftStep,
  FlowDraft,
} from '../../worker/flows/definition'
import { limits } from '../../worker/limits'
import {
  ConditionRow,
  EventPicker,
  TriggerInputs,
  WaitInputs,
} from '../rules/inputs'
import {
  type Condition,
  conditionOf,
  newRow,
  type Row,
  rowOf,
  type SeenEventName,
  waitOf,
  waitPresets,
  waitSecondsOf,
} from '../rules/model'
import { Button, ErrorLine, inputBase, inputLook, labelLook } from '../ui'
import { entryLabels } from './step-words'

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
  onName,
  onDraft,
  seenEvents,
  hasSuggestions,
  fieldError,
}: Common & {
  name: string
  nameError: string | undefined
  draft: FlowDraft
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
        </p>
        <ErrorLine message={fieldError('no_reentry_seconds')} />
      </div>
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

/** One entry of a condition step: a value, or an event since entering. */
type Entry = { key: number } & (
  | { row: Row }
  | { event: string; op: 'happened' | 'not_happened' }
)

function entryFrom(condition: DraftCondition, key: number): Entry {
  return condition.event === undefined
    ? { key, row: rowFrom(condition) }
    : {
        key,
        event: condition.event,
        op: condition.op === 'not_happened' ? 'not_happened' : 'happened',
      }
}

export function ConditionPanel({
  step,
  onChange,
  seenEvents,
  hasSuggestions,
  fieldError,
}: Common & {
  step: DraftStep & { type: 'condition' }
  onChange: (step: DraftStep) => void
  hasSuggestions: boolean
}) {
  const [entries, setEntries] = useState(() => step.all.map(entryFrom))
  const [nextKey, setNextKey] = useState(step.all.length)
  const change = (next: Entry[]) => {
    setEntries(next)
    onChange({
      ...step,
      all: next.map((one) =>
        'row' in one ? conditionOf(one.row) : { event: one.event, op: one.op },
      ),
    })
  }
  const put = (next: Entry) =>
    change(entries.map((one) => (one.key === next.key ? next : one)))
  const add = (entry: { row: Row } | { event: string; op: 'happened' }) => {
    change([...entries, { key: nextKey, ...entry }])
    setNextKey(nextKey + 1)
  }
  const full = entries.length >= limits.conditionsPerRule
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
            <li key={entry.key}>
              <label htmlFor={`field-all.${index}`} className={labelLook}>
                Condition {index + 1}: this event
              </label>
              <EventPicker
                id={`field-all.${index}`}
                value={entry.event}
                seenEvents={seenEvents}
                placeholder="app_opened"
                emptyLabel="Choose an event"
                invalid={fieldError(`all.${index}`) != null}
                onChange={(event) => put({ ...entry, event })}
              />
              <div className="mt-2 flex flex-wrap gap-2">
                <select
                  aria-label={`Condition ${index + 1}: happened or not`}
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
                <Button
                  variant="quiet"
                  onClick={() =>
                    change(entries.filter((one) => one.key !== entry.key))
                  }
                >
                  Remove
                </Button>
              </div>
              <ErrorLine message={fieldError(`all.${index}`)} />
            </li>
          ),
        )}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="quiet"
          disabled={full}
          onClick={() => add({ row: newRow() })}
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
      </div>
      <p className="text-xs text-muted">
        A value is a property of the event that started the flow (
        <code className="font-mono">properties.cart_value</code>) or one of the
        person's traits now (<code className="font-mono">traits.plan</code>).
      </p>
      <ErrorLine message={fieldError('all')} />
    </div>
  )
}
