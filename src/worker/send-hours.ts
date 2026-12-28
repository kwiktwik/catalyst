import { limits } from './limits'

/**
 * The allowed hours of one message (docs/FLOWS.md, "Allowed hours"): from one
 * time of the day to another, in a time zone. `to` before `from` goes over
 * midnight. A message that falls due outside them waits until they open.
 */
export type SendHours = {
  /** `09:00`, the first minute a message may go out. */
  from: string
  /** `21:00`, the first minute it may not. */
  to: string
  /** An IANA name, like `Asia/Kolkata`. */
  time_zone: string
  /**
   * The trait that holds the person's own zone, like `traits.time_zone`. The
   * hours are then read in that one, and in `time_zone` for a person without
   * the trait or with a value that is no time zone.
   */
  time_zone_trait?: string
}

const minuteMs = 60_000
const dayMinutes = 24 * 60
const traitPattern = /^traits(\.[^.\s]+)+$/
const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/

/**
 * A formatter is slow to make, and one page of messages asks for the same few.
 * A trait can hold any spelling of a zone, so it starts over when it is full.
 */
const clocksKept = 500
const clocks = new Map<string, Intl.DateTimeFormat>()

/** Throws a `RangeError` for a time zone that does not exist. */
function clockOf(timeZone: string): Intl.DateTimeFormat {
  let clock = clocks.get(timeZone)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    })
    if (clocks.size >= clocksKept) clocks.clear()
    clocks.set(timeZone, clock)
  }
  return clock
}

export function isTimeZone(name: string): boolean {
  try {
    clockOf(name)
    return true
  } catch {
    return false
  }
}

const inDay = (minutes: number) =>
  ((minutes % dayMinutes) + dayMinutes) % dayMinutes

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(':').map(Number)
  return (hours ?? 0) * 60 + (minutes ?? 0)
}

/** What is wrong with the hours as one sentence, or `null`. */
export function sendHoursProblem({
  from,
  to,
  time_zone,
  time_zone_trait,
}: SendHours): string | null {
  if (!timePattern.test(from) || !timePattern.test(to)) {
    return 'Enter both times as hours and minutes, like 09:00 and 21:00.'
  }
  if (time_zone === '') return 'Choose a time zone.'
  if (!isTimeZone(time_zone)) {
    return `There is no time zone ${time_zone}. Use a name like Asia/Kolkata.`
  }
  if (
    time_zone_trait !== undefined &&
    !(
      traitPattern.test(time_zone_trait) &&
      time_zone_trait.length <= limits.zoneTraitChars
    )
  ) {
    return "Send the trait with the person's own time zone as a path, like traits.time_zone. Leave it empty to use one time zone for everyone."
  }
  // The cron looks once a minute, so a message could miss a very short time every day.
  return inDay(minutesOf(to) - minutesOf(from)) < limits.sendHoursMinutes
    ? `Leave at least ${limits.sendHoursMinutes} minutes between the two times.`
    : null
}

/** "09:00 to 21:00, Asia/Kolkata", or "09:00 to 21:00, the person's own time zone (traits.time_zone), else Asia/Kolkata" */
export function sendHoursWords({
  from,
  to,
  time_zone,
  time_zone_trait,
}: SendHours): string {
  const zone = time_zone_trait
    ? `the person's own time zone (${time_zone_trait}), else ${time_zone}`
    : time_zone
  return `${from} to ${to}, ${zone}`
}

/**
 * When a message due at `now` may go out: `now` itself inside the hours, else
 * the moment they open. When the clocks change before that, it is the moment
 * the clock on the wall says so, also when it jumps over the opening time.
 */
export function opensAt(
  { from, to, time_zone }: SendHours,
  now: number,
): number {
  const clock = clockOf(time_zone)
  const wall = (at: number) => {
    const parts = clock.formatToParts(at)
    const part = (type: 'hour' | 'minute') =>
      Number(parts.find((one) => one.type === type)?.value)
    return part('hour') * 60 + part('minute')
  }
  const opening = minutesOf(from)
  const open = inDay(minutesOf(to) - opening)
  const sinceOpening = (at: number) => inDay(wall(at) - opening)
  if (sinceOpening(now) < open) return now

  /** From here on, `at` a whole minute, as if the clocks never changed. */
  const nextOpening = (at: number) =>
    at + (dayMinutes - sinceOpening(at)) * minuteMs
  const offset = (at: number) => inDay(wall(at) - Math.floor(at / minuteMs))
  const start = now - (now % minuteMs)
  const next = nextOpening(start)
  if (offset(next) === offset(start)) return next

  // The clocks change on the way: find the minute they do.
  let before = start
  let after = next
  while (after - before > minuteMs) {
    const middle =
      before + Math.floor((after - before) / 2 / minuteMs) * minuteMs
    if (offset(middle) === offset(start)) before = middle
    else after = middle
  }
  return sinceOpening(after) < open ? after : nextOpening(after)
}
