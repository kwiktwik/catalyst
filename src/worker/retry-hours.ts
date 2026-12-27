import { limits } from './limits'

/**
 * The slow ladder of one message (docs/RULES.md, "Not now"): the hours after
 * its first try at which it is tried again when the provider says "not now for
 * this person". Without one such a message fails, like any other the provider
 * refuses.
 */

const { max, steps } = limits.retryHours

/** What is wrong with the ladder as one sentence, or `null`. */
export function retryHoursProblem(raw: unknown): string | null {
  if (
    !Array.isArray(raw) ||
    !raw.every((hour) => Number.isInteger(hour) && hour >= 1 && hour <= max)
  ) {
    return `Enter the hours as whole numbers from 1 to ${max}, like 3, 6, 12.`
  }
  if (raw.length > steps) return `Enter at most ${steps} times.`
  return raw.every((hour, index) => index === 0 || hour > raw[index - 1])
    ? null
    : 'Enter the hours from the shortest to the longest, each once.'
}

/** "after 3, 6 and 12 hours" */
export function retryHoursWords(hours: readonly number[]): string {
  const last = hours.at(-1)
  const list =
    hours.length > 1 ? `${hours.slice(0, -1).join(', ')} and ${last}` : last
  return `after ${list} ${last === 1 ? 'hour' : 'hours'}`
}
