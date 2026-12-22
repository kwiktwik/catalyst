/**
 * The one interface every channel kind implements (PRD section 7).
 * How to add a kind, and what each member means: docs/CHANNELS.md.
 */

/** One input of a form the screen draws: the connect form (`configFields`) or the message editor (`messageFields`). */
export type Field = {
  key: string
  label: string
  type: 'text' | 'secret' | 'textarea' | 'select' | 'list'
  required: boolean
  help?: string
  options?: { value: string; label: string }[]
  templated?: 'text' | 'html' // rendered with {{ }} before send; 'html' escapes values
}

export type SendResult =
  | { ok: true; providerMessageId: string | null }
  | {
      ok: false
      retryable: boolean
      reason: string
      detail?: string
      channelBroken?: boolean
    }

/** The event a send is about, in the JSON shape `/api` uses. */
export type EventRow = {
  event_id: string
  name: string
  user_id: string
  occurred_at: string
  received_at: string
  properties: Record<string, unknown>
}

export type SendInput = {
  deliveryId: string
  config: Record<string, unknown>
  to: string | null
  message: Record<string, unknown> // already rendered
  unsubscribeUrl: string | null // this user's link for the kind's medium; null when `recipientTrait` is null
  context: {
    product: { id: string; name: string }
    rule: { id: string; name: string }
    event: EventRow
    user: { id: string; traits: Record<string, unknown> }
  }
}

export interface ChannelAdapter {
  kind: string // 'whatsapp_cloud'
  medium: string // 'whatsapp': what a person unsubscribes from
  /** What the medium's messages are called on the unsubscribe page: 'emails'. Default: '<medium> messages'. */
  messagesName?: string
  label: string // shown in the connect list
  recipientTrait: string | null // 'phone', 'email'; null when the channel has no per-user address
  idempotent: boolean // the provider dedupes on the delivery id
  configFields: Field[] // drives the connect form; 'secret' fields are encrypted and never returned
  messageFields: Field[] // drives the rule's message editor
  verify(
    config: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; reason: string }>
  send(input: SendInput): Promise<SendResult>
}
