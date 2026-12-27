import { useState } from 'react'
import { limits } from '../worker/limits'
import { ErrorLine, inputLook, labelLook } from './ui'

/** The hours as typed, "3, 6, 12". Text that is no list of numbers stays text, and the server says what is wrong. */
function hoursOf(text: string): number[] | string {
  const parts = text.split(/[\s,]+/).filter(Boolean)
  const hours = parts.map(Number)
  return hours.some(Number.isNaN) ? text : hours
}

/** The slow ladder of one message. Shown for a channel whose provider may say "not now for this person". */
export function RetryHoursInput({
  hours,
  onChange,
  error,
}: {
  hours: number[]
  onChange: (hours: number[] | string) => void
  error: string | undefined
}) {
  const [text, setText] = useState(() => hours.join(', '))
  return (
    <div>
      <label htmlFor="field-retry_hours" className={labelLook}>
        If the provider says "not now", try again after (hours)
      </label>
      <input
        id="field-retry_hours"
        value={text}
        placeholder="3, 6, 12, 24"
        autoComplete="off"
        onChange={(event) => {
          setText(event.target.value)
          onChange(hoursOf(event.target.value))
        }}
        aria-invalid={error ? true : undefined}
        className={inputLook}
      />
      <p className="mt-1 text-xs text-muted">
        A provider may hold a message back from someone who got many lately.
        Counted from the first try, at most {limits.retryHours.max} hours. Leave
        empty to give up at once.
      </p>
      <ErrorLine message={error} />
    </div>
  )
}
