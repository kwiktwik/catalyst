import type { SendHours } from '../worker/send-hours'
import { ErrorLine, inputLook, labelLook } from './ui'

const zoneHere = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** Every zone the browser knows. `UTC` is not in its list, and an agent may have written an old name. */
function zonesWith(chosen: string): string[] {
  return [
    ...new Set(
      ['UTC', chosen, ...Intl.supportedValuesOf('timeZone')].filter(Boolean),
    ),
  ].sort()
}

/** The allowed hours of one message. Off is `undefined`: it goes out at any hour. */
export function SendHoursInput({
  hours,
  onChange,
  error,
}: {
  hours: SendHours | undefined
  onChange: (hours: SendHours | undefined) => void
  error: string | undefined
}) {
  const invalid = error ? true : undefined
  return (
    <fieldset className="space-y-3">
      <legend className="sr-only">Allowed hours</legend>
      <label className="flex items-start gap-2">
        <input
          id="field-send_hours"
          type="checkbox"
          className="mt-1"
          checked={hours !== undefined}
          onChange={(event) =>
            onChange(
              event.target.checked
                ? { from: '09:00', to: '21:00', time_zone: zoneHere() }
                : undefined,
            )
          }
        />
        <span>
          Only send at certain hours
          <span className="block text-xs text-muted">
            A message that falls due outside them waits until they open. An
            event that ends the flow still stops it.
          </span>
        </span>
      </label>
      {hours ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {(['from', 'to'] as const).map((side) => (
            <div key={side}>
              <label htmlFor={`field-send_hours.${side}`} className={labelLook}>
                {side === 'from' ? 'From' : 'Until'}
              </label>
              <input
                id={`field-send_hours.${side}`}
                type="time"
                value={hours[side]}
                onChange={(event) =>
                  onChange({ ...hours, [side]: event.target.value })
                }
                aria-invalid={invalid}
                className={inputLook}
              />
            </div>
          ))}
          <div className="sm:col-span-2">
            <label htmlFor="field-send_hours.time_zone" className={labelLook}>
              Time zone
            </label>
            <select
              id="field-send_hours.time_zone"
              value={hours.time_zone}
              onChange={(event) =>
                onChange({ ...hours, time_zone: event.target.value })
              }
              aria-invalid={invalid}
              className={inputLook}
            >
              {hours.time_zone === '' ? (
                <option value="">Choose a time zone</option>
              ) : null}
              {zonesWith(hours.time_zone).map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <label
              htmlFor="field-send_hours.time_zone_trait"
              className={labelLook}
            >
              Trait with the person's own time zone{' '}
              <span className="font-normal text-muted">(optional)</span>
            </label>
            <input
              id="field-send_hours.time_zone_trait"
              value={hours.time_zone_trait ?? ''}
              placeholder="traits.time_zone"
              onChange={(event) => {
                const { time_zone_trait: _, ...rest } = hours
                const trait = event.target.value.trim()
                onChange(trait ? { ...rest, time_zone_trait: trait } : rest)
              }}
              aria-invalid={invalid}
              className={`${inputLook} font-mono`}
            />
            <p className="mt-2 text-xs text-muted">
              The hours are then read in the zone it holds, a name like
              Asia/Kolkata. Someone without one gets the time zone above.
            </p>
          </div>
        </div>
      ) : null}
      <ErrorLine message={error} />
    </fieldset>
  )
}
