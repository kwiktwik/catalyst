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
  /**
   * Filled by picking a template from `listTemplates`; the plain form does not
   * show it. Without `templated` it is set by the template alone.
   */
  pickerOnly?: true
}

/** One value a person fills in for a template. It is stored at `message[key]`, or `message[key][index]` for a `list` field. */
export type TemplateInput = {
  key: string
  index?: number
  label: string
  required: boolean
  example?: string
  help?: string
  /** The part of the preview this value shows in, and the text it replaces there. */
  part: number
  placeholder: string
}

/** A message template the provider holds. The screens draw it from this alone. */
export type ChannelTemplate = {
  /** Unique in one channel's list. */
  id: string
  name: string
  language: string | null
  category: string | null
  status: { label: string; tone: 'good' | 'waiting' | 'bad' }
  /** Why a rule cannot use it, as one sentence; `null` when it can. */
  problem: string | null
  /** The message fields that name this template. */
  pick: Record<string, string>
  /** The other message fields it sets by itself (`pickerOnly`, not `templated`). */
  set: Record<string, string | string[]>
  inputs: TemplateInput[]
  /** The message as a person sees it, top to bottom. */
  parts: { role: 'header' | 'body' | 'footer' | 'button'; text: string }[]
}

/** Why the templates cannot be read, for a person who has to fix it. */
export type TemplateListProblem = {
  /** What is wrong, as one sentence. */
  title: string
  /** What to do about it, one step a line. */
  next: string[]
  /** Where it is fixed: in the channel's own fields, or by asking again. */
  action: 'edit_channel' | 'retry'
  /** The provider's own words. */
  detail: string | null
  /** An optional field was never filled in. Nothing is broken. */
  setup?: true
}

export type TemplateList =
  | {
      ok: true
      templates: ChannelTemplate[]
      /** More exist than were read. */
      truncated: boolean
      /** Where the customer edits them at the provider. */
      manageUrl: string | null
    }
  | { ok: false; problem: TemplateListProblem }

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
  /**
   * The provider's templates. With `message`, only the ones that message could
   * mean are needed. Must not throw.
   */
  listTemplates?(
    config: Record<string, unknown>,
    message?: Record<string, unknown>,
  ): Promise<TemplateList>
}
