/** Comparing two drafts by what they do. Pure, for the Worker and the screens. */

/** Without what is empty, with trimmed text, and every object's keys in one order. */
function plainForm(value: unknown): unknown {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.map(plainForm)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .map(([key, one]) => [key, plainForm(one)] as const)
      .filter(
        ([, one]) =>
          one != null && one !== '' && !(Array.isArray(one) && !one.length),
      )
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  )
}

/** Whether two flows, or two messages, are the same. An empty field is as good as none. */
export function isSame(a: unknown, b: unknown): boolean {
  return JSON.stringify(plainForm(a)) === JSON.stringify(plainForm(b))
}
