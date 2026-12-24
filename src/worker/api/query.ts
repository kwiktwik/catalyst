import { validator } from 'hono/validator'
import type { z } from 'zod'
import { invalidQuery } from '../services/refusal'

/** Validates the filters in the address against a list's schema. */
export function filters<T extends z.ZodType>(schema: T) {
  return validator('query', (value) => {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw invalidQuery()
    return parsed.data as z.output<T>
  })
}
