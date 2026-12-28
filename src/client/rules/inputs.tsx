import { useState } from 'react'
import { Button, ErrorLine, inputBase, inputLook, labelLook } from '../ui'
import {
  maxConditions,
  newRow,
  numericOps,
  type Op,
  opLabels,
  type Row,
  type SeenEventName,
  type ValueType,
  valuelessOps,
  type WaitUnit,
  waitPresets,
} from './model'

/** The parts of the rule editor that say when a message goes out. */

type FieldError = (field: string) => string | undefined

export function ConditionRow({
  row,
  index,
  error,
  hasSuggestions,
  onChange,
  onRemove,
}: {
  row: Row
  index: number
  error: string | undefined
  hasSuggestions: boolean
  onChange: (row: Row) => void
  onRemove: () => void
}) {
  const numeric = numericOps.includes(row.op)
  const valueless = valuelessOps.includes(row.op)
  const type = numeric ? 'number' : row.type
  return (
    <li>
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label={`Condition ${index + 1} field`}
          list={hasSuggestions ? 'rule-condition-paths' : undefined}
          value={row.path}
          placeholder="properties.cart_value"
          onChange={(event) => onChange({ ...row, path: event.target.value })}
          className={`${inputBase} min-w-48 flex-1 font-mono text-sm`}
        />
        <select
          aria-label={`Condition ${index + 1} comparison`}
          value={row.op}
          onChange={(event) =>
            onChange({ ...row, op: event.target.value as Op })
          }
          className={`${inputBase} text-sm`}
        >
          {opLabels.map((item) => (
            <option key={item.op} value={item.op}>
              {item.label}
            </option>
          ))}
        </select>
        {valueless ? null : (
          <>
            {type === 'true' || type === 'false' ? null : (
              <input
                aria-label={`Condition ${index + 1} value`}
                value={row.text}
                inputMode={type === 'number' ? 'decimal' : undefined}
                placeholder={type === 'number' ? '1000' : 'value'}
                onChange={(event) =>
                  onChange({ ...row, text: event.target.value })
                }
                className={`${inputBase} w-36 text-sm`}
              />
            )}
            <select
              aria-label={`Condition ${index + 1} value type`}
              value={type}
              disabled={numeric}
              onChange={(event) =>
                onChange({ ...row, type: event.target.value as ValueType })
              }
              className={`${inputBase} text-sm disabled:opacity-60`}
            >
              <option value="text">Text</option>
              <option value="number">Number</option>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          </>
        )}
        <Button variant="quiet" onClick={onRemove}>
          Remove
        </Button>
      </div>
      <ErrorLine message={error} />
    </li>
  )
}

const otherEvent = '\u0000other'

/**
 * An event name: a dropdown of the names Catalyst has received, and
 * "Another event…" to type one that has not arrived yet.
 */
export function EventPicker({
  id,
  value,
  seenEvents,
  placeholder,
  emptyLabel,
  hints,
  invalid,
  onChange,
}: {
  id: string
  value: string
  seenEvents: SeenEventName[]
  placeholder: string
  emptyLabel: string
  /** Shown while no event is set: one line for the dropdown, one for the text box. */
  hints?: { list: string; typing: string }
  invalid: boolean
  onChange: (next: string) => void
}) {
  const names = seenEvents.map((item) => item.name)
  const trimmed = value.trim()
  // `null` until the person picks a mode, so a list that loads later still shows.
  const [chosen, setTyping] = useState<boolean | null>(null)
  const typing =
    chosen ??
    (names.length === 0 || (trimmed !== '' && !names.includes(trimmed)))
  const hint =
    hints && trimmed === '' ? (
      <p className="mt-1 text-xs text-muted">
        {typing ? hints.typing : hints.list}
      </p>
    ) : null
  if (typing) {
    return (
      <>
        <div className="mt-1 flex gap-2">
          <input
            id={id}
            value={value}
            placeholder={placeholder}
            onChange={(event) => onChange(event.target.value)}
            aria-invalid={invalid ? true : undefined}
            className={`${inputBase} min-w-0 flex-1 font-mono`}
          />
          {names.length > 0 ? (
            <Button
              variant="quiet"
              onClick={() => {
                setTyping(false)
                if (!names.includes(trimmed)) onChange('')
              }}
            >
              Choose from list
            </Button>
          ) : null}
        </div>
        {hint}
      </>
    )
  }
  return (
    <>
      <select
        id={id}
        value={value}
        onChange={(event) => {
          if (event.target.value === otherEvent) {
            setTyping(true)
            onChange('')
          } else {
            onChange(event.target.value)
          }
        }}
        aria-invalid={invalid ? true : undefined}
        className={`${inputLook} font-mono`}
      >
        <option value="">{emptyLabel}</option>
        {names.map((name) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
        <option value={otherEvent}>Another event…</option>
      </select>
      {hint}
    </>
  )
}

/** The event that starts a rule or a flow, and its conditions. */
export function TriggerInputs({
  eventName,
  onEventName,
  rows,
  onRows,
  seenEvents,
  hasSuggestions,
  fieldError,
}: {
  eventName: string
  onEventName: (next: string) => void
  rows: Row[]
  onRows: (next: Row[]) => void
  seenEvents: SeenEventName[]
  hasSuggestions: boolean
  fieldError: FieldError
}) {
  const trimmedEvent = eventName.trim()
  const eventSeen = seenEvents.some((item) => item.name === trimmedEvent)
  return (
    <>
      <div>
        <label htmlFor="field-event_name" className={labelLook}>
          When this event arrives
        </label>
        <EventPicker
          id="field-event_name"
          value={eventName}
          seenEvents={seenEvents}
          placeholder="signed_up"
          emptyLabel="Choose an event"
          hints={{
            list: 'Pick one your server already sends, or choose "Another event…" to type a new name.',
            typing: 'Type the event name your server sends.',
          }}
          invalid={fieldError('event_name') != null}
          onChange={onEventName}
        />
        {trimmedEvent === '' ? null : eventSeen ? (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-good">
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 rounded-full bg-good"
            />
            Catalyst has received{' '}
            <code className="font-mono">{trimmedEvent}</code>.
          </p>
        ) : (
          <p className="mt-1 flex items-center gap-1.5 text-xs text-warn">
            <span
              aria-hidden="true"
              className="inline-block h-1.5 w-1.5 rounded-full bg-warn"
            />
            No <code className="font-mono">{trimmedEvent}</code> event has
            arrived yet. You can save now and wire it up afterward.
          </p>
        )}
        <ErrorLine message={fieldError('event_name')} />
      </div>
      <fieldset>
        <legend className="text-sm font-medium text-ink">
          And all of these hold{' '}
          <span className="font-normal text-muted">(optional)</span>
        </legend>
        <p className="mt-1 text-xs text-muted">
          Check the event's properties (
          <code className="font-mono">properties.cart_value</code>) or the
          user's traits (<code className="font-mono">traits.plan</code>).
        </p>
        <ul className="mt-2 space-y-2">
          {rows.map((row, index) => (
            <ConditionRow
              key={row.key}
              row={row}
              index={index}
              hasSuggestions={hasSuggestions}
              error={fieldError(`conditions.${index}`)}
              onChange={(next) =>
                onRows(rows.map((item) => (item.key === row.key ? next : item)))
              }
              onRemove={() =>
                onRows(rows.filter((item) => item.key !== row.key))
              }
            />
          ))}
        </ul>
        {rows.length > 0 ? (
          <p className="mt-2 text-xs text-muted">
            All conditions must hold. A missing field fails every comparison
            except "is not" and "is not set".
          </p>
        ) : null}
        <div className="mt-2">
          <Button
            variant="quiet"
            disabled={rows.length >= maxConditions}
            onClick={() => onRows([...rows, newRow()])}
          >
            Add condition
          </Button>
        </div>
        <ErrorLine message={fieldError('conditions')} />
      </fieldset>
    </>
  )
}

export function TriggerFields(props: Parameters<typeof TriggerInputs>[0]) {
  return (
    <section className="space-y-5 py-6">
      <h2 className="font-semibold">2. Trigger & conditions</h2>
      <TriggerInputs {...props} />
    </section>
  )
}

/** A number, its unit, and a few usual waits. Its label points to `field-wait_seconds`. */
export function WaitInputs({
  amount,
  unit,
  onWait,
  presets,
  invalid,
  id = 'field-wait_seconds',
  unitLabel = 'Wait unit',
}: {
  amount: string
  unit: WaitUnit
  onWait: (amount: string, unit: WaitUnit) => void
  presets: typeof waitPresets
  invalid: boolean
  id?: string
  unitLabel?: string
}) {
  return (
    <>
      <div className="mt-1 flex gap-2">
        <input
          id={id}
          value={amount}
          inputMode="decimal"
          placeholder="0"
          onChange={(event) => onWait(event.target.value, unit)}
          aria-invalid={invalid ? true : undefined}
          className={`${inputBase} w-28`}
        />
        <select
          aria-label={unitLabel}
          value={unit}
          onChange={(event) => onWait(amount, event.target.value as WaitUnit)}
          className={inputBase}
        >
          <option value="minutes">minutes</option>
          <option value="hours">hours</option>
          <option value="days">days</option>
        </select>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {presets.map((preset) => {
          const active = amount.trim() === preset.amount && unit === preset.unit
          return (
            <button
              key={preset.label}
              type="button"
              aria-pressed={active}
              onClick={() => {
                onWait(preset.amount, preset.unit)
              }}
              className={`rounded-full border px-2.5 py-0.5 text-xs ${active ? 'border-accent bg-accent-soft font-medium text-accent' : 'border-line-strong bg-card text-ink hover:border-accent'}`}
            >
              {preset.label}
            </button>
          )
        })}
      </div>
    </>
  )
}

/** How long to wait, and the event that cancels the message meanwhile. */
export function TimingFields({
  waitAmount,
  waitUnit,
  onWait,
  waitIsZero,
  unlessEvent,
  onUnlessEvent,
  seenEvents,
  fieldError,
}: {
  waitAmount: string
  waitUnit: WaitUnit
  onWait: (amount: string, unit: WaitUnit) => void
  waitIsZero: boolean
  unlessEvent: string
  onUnlessEvent: (next: string) => void
  seenEvents: SeenEventName[]
  fieldError: FieldError
}) {
  const trimmedUnless = unlessEvent.trim()
  return (
    <section className="space-y-4 py-6">
      <h2 className="font-semibold">3. Timing & cancellation</h2>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
        <div>
          <label htmlFor="field-wait_seconds" className={labelLook}>
            Wait before sending
          </label>
          <WaitInputs
            amount={waitAmount}
            unit={waitUnit}
            onWait={onWait}
            presets={waitPresets}
            invalid={fieldError('wait_seconds') != null}
          />
          <p className="mt-2 text-xs text-muted">
            0 sends at once. Up to 30 days. The message, the channel and whether
            the rule is on are read when the wait ends.
          </p>
          <ErrorLine message={fieldError('wait_seconds')} />
        </div>
        <div>
          <label htmlFor="field-unless_event" className={labelLook}>
            Unless this event happens{' '}
            <span className="font-normal text-muted">(optional)</span>
          </label>
          <EventPicker
            id="field-unless_event"
            value={unlessEvent}
            seenEvents={seenEvents}
            placeholder="order_paid"
            emptyLabel="No cancelling event"
            invalid={fieldError('unless_event') != null}
            onChange={onUnlessEvent}
          />
          <p className="mt-1 text-xs text-muted">
            Nothing is sent if the same user does this event after the one that
            started the rule, by the time the message is due.
          </p>
          <ErrorLine message={fieldError('unless_event')} />
        </div>
      </div>
      {trimmedUnless !== '' && waitIsZero ? (
        <p className="rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">
          Wait is 0, so this rule sends immediately. Add a wait if you want time
          for <code className="font-mono">{trimmedUnless}</code> to cancel it
          first.
        </p>
      ) : null}
    </section>
  )
}
