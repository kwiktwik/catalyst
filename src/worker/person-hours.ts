import { valueAt } from './pipeline/match'
import { isTimeZone, type SendHours } from './send-hours'

/** The hours as they are for one person: in the zone their trait holds, if that is one. */
export function hoursFor(
  hours: SendHours,
  traits: Record<string, unknown>,
): SendHours {
  const { time_zone_trait, ...own } = hours
  if (time_zone_trait === undefined) return hours
  const value = valueAt({ properties: {}, traits }, time_zone_trait)
  const zone = typeof value === 'string' ? value.trim() : ''
  return zone !== '' && isTimeZone(zone) ? { ...own, time_zone: zone } : own
}
