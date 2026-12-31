import type { Field } from '../worker/channels/types'
import { isSame } from '../worker/flows/same'

type MessageKind = {
  medium: string
  messageFields: Field[]
  templates?: boolean
}

/**
 * Whether a message can move from a channel of one kind to one of the other as
 * it is: both send on one medium and have the same fields, like two email
 * providers. Templates are in the account of one channel, so they stay behind.
 */
export function takesMessageOf(
  from: MessageKind | undefined,
  to: MessageKind | undefined,
): boolean {
  return (
    from !== undefined &&
    to !== undefined &&
    from.medium === to.medium &&
    !from.templates &&
    !to.templates &&
    isSame(from.messageFields, to.messageFields)
  )
}
