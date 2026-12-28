import { limits } from '../limits'
import type { Sensitive } from '../sensitive'

/**
 * The key of a flow (docs/FLOWS.md, "One run per order"): one property, like
 * `properties.order_id`, whose value says which order, booking or cart an event
 * is about. The value is read and compared in SQL only, always as text, so `17`
 * and `"17"` are the same everywhere.
 */

const keyPath = /^properties(\.[^.\s"\\=]+)+$/

export function keyProblem(key: string): string | null {
  return keyPath.test(key) && key.length <= limits.flowKeyChars
    ? null
    : 'The key is one property of the events, like properties.order_id. Leave it empty for one run per person.'
}

/** `order_id` for `properties.order_id`. */
export const keyLabel = (key: string): string => key.slice('properties.'.length)

/**
 * SQL: the value that `properties` has at `key`, as text. `null` when there is
 * no key, and when the property is missing, empty, longer than a value may be,
 * or no text, number, true or false. Both are SQL expressions.
 */
export function keyValueSql(properties: string, key: string): string {
  const path = `'$."' || replace(substr(${key}, ${'properties.'.length + 1}), '.', '"."') || '"'`
  const value = `CASE json_type(${properties}, ${path})
      WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
      WHEN 'text' THEN json_extract(${properties}, ${path})
      WHEN 'integer' THEN CAST(json_extract(${properties}, ${path}) AS TEXT)
      WHEN 'real' THEN CAST(json_extract(${properties}, ${path}) AS TEXT) END`
  return `(SELECT k.v FROM (SELECT ${value} AS v) k WHERE length(k.v) BETWEEN 1 AND ${limits.flowKeyValueChars})`
}

/** SQL: the value of `key` in the event that started the run `run`. */
export const startValueSql = (run: string, key: string): string =>
  `(SELECT ${keyValueSql('t.properties', key)} FROM events t
    WHERE t.product_id = ${run}.product_id AND t.event_id = ${run}.event_id)`

/** What `flow_runs.run_key` holds. The property is part of it, so another key later never meets the same value. */
export const runKeyOf = (key: string | null, value: string | null): string =>
  key === null || value === null ? '' : `${key}=${value}`

/** Of a run, for the screens and agents, with dots for a sensitive value: `null` when its flow had no key. */
export type RunKey = { path: string; value: string }

export function readRunKey(
  stored: string,
  sensitive: Sensitive,
): RunKey | null {
  // A path has no "=" (`keyPath`), a value may.
  const at = stored.indexOf('=')
  if (at < 0) return null
  const path = stored.slice(0, at)
  return { path, value: String(sensitive.shown(stored.slice(at + 1), path)) }
}

/** "order_id 17". */
export const runKeyWords = ({ path, value }: RunKey): string =>
  `${keyLabel(path)} ${value}`
