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
  /** The provider lists it as marketing, so no transactional message may use it. */
  marketing?: true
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
  | {
      ok: true
      providerMessageId: string | null
      /** The address the provider uses for this person, only when it is not the one sent to. */
      providerAddress?: string
      /** Which way it went, a key of the adapter's `routes`. */
      route?: string
    }
  | {
      ok: false
      retryable: boolean
      reason: string
      detail?: string
      channelBroken?: boolean
      /** The provider did not say what became of it (a timeout, a broken connection), so the message may have gone out. */
      noAnswer?: true
      /** "Not now for this person": the provider may take the same message in some hours. Needs `saysNotNow`. */
      notNow?: true
      /** The person told the provider that they want no more of these messages. */
      optedOut?: true
      /** The provider said at once that the address bounced for good. With the reason `bounced`, and its words in `detail`. */
      bounced?: true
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

/** What a provider reports after a send, or a person's reply that stops or allows messages. */
export type ChannelUpdate =
  | {
      type: 'receipt'
      providerMessageId: string
      status: 'delivered' | 'read' | 'failed'
      /** UTC milliseconds. */
      at: number
      reason?: string
      detail?: string
      /** On `failed`: as in `SendResult`. */
      notNow?: true
      /** On `failed`: as in `SendResult`. */
      optedOut?: true
      /** With `optedOut`: whose message it was, normalised as `normaliseAddress` does. */
      address?: string | null
      /** The way it really went, when the provider says. Corrects the one `send` gave. */
      route?: string
    }
  | {
      /** The address did not take the message. For good, unless `temporary`: then nothing is stopped. */
      type: 'receipt'
      providerMessageId: string
      status: 'bounced'
      at: number
      /** The provider's words. */
      reason: string
      temporary?: true
    }
  | {
      /** The person marked the message as spam: nothing more goes to the address. */
      type: 'receipt'
      providerMessageId: string
      status: 'complained'
      at: number
    }
  | {
      type: 'opt_out' | 'opt_in'
      /** Set when the person did it at the provider and not in a reply. */
      source?: 'provider'
      /** Normalised as `normaliseAddress` does; `null` when the provider hid it. */
      address: string | null
      /** The message the person answered, when the provider says. */
      providerMessageId: string | null
      at: number
    }

export type CallbackInput = {
  method: string
  url: URL
  headers: Headers
  /** The raw request body, for the signature. */
  body: string
  config: Record<string, unknown>
  /** The token Catalyst shows next to the callback URL. */
  token: string
  /** The public config of every channel of this kind in the product, this one included. */
  peers: Record<string, unknown>[]
  /** UTC milliseconds, to refuse a signature that is too old. */
  now: number
}

export type CallbackResult = {
  status: 200 | 400 | 403
  /** Plain text. */
  body?: string
  updates: ChannelUpdate[]
}

/** Requests the provider makes to Catalyst: receipts and replies. */
export type ChannelCallback = {
  /** What a person gets from it, in a sentence. */
  does: string
  /** Whether the provider also says that a message was read. Without it a flow cannot ask. */
  reportsRead: boolean
  /** Whether the provider wants the verify token when the URL is saved there. */
  usesToken: boolean
  /** What to do at the provider, one step a line, shown next to the URL and the token. */
  steps: string[]
  /** What to check when messages arrive but no update does. */
  ifSilent: string
  /** What the config still lacks before updates are accepted, as one sentence, or `null`. */
  missing(config: Record<string, unknown>): string | null
  /** Checks that the request is the provider's, and reads it. Unsigned requests are `403` with no updates. */
  receive(input: CallbackInput): Promise<CallbackResult>
}

/** One thing a person needs before they can connect the kind, shown above the connect form. */
export type SetupItem = {
  /** What it is: "Access token". */
  need: string
  /** Where to find it or how to get it, in a sentence or two. */
  where: string
  /** The page it is on. */
  url?: string
}

export interface ChannelAdapter {
  kind: string // 'whatsapp_cloud'
  medium: string // 'whatsapp': what a person unsubscribes from
  /** What the medium's messages are called on the unsubscribe page: 'emails'. Default: '<medium> messages'. */
  messagesName?: string
  label: string // shown in the connect list
  recipientTrait: string | null // 'phone', 'email'; null when the channel has no per-user address
  idempotent: boolean // the provider dedupes on the delivery id
  /** The ways the kind can send a message, by key, as a person reads them. Only for a kind with more than one. */
  routes?: Record<string, string>
  /** The provider may answer "not now for this person", so its messages can have slow retries. */
  saysNotNow?: true
  /** What a person needs to connect it, in the order they need it. */
  setup?: SetupItem[]
  configFields: Field[] // drives the connect form; 'secret' fields are encrypted and never returned
  messageFields: Field[] // drives the rule's message editor
  verify(
    config: Record<string, unknown>,
  ): Promise<{ ok: true } | { ok: false; reason: string }>
  send(input: SendInput): Promise<SendResult>
  /** One spelling per address, so a reply finds the person however the trait is written. Default: the trimmed text. `null` when it is not an address. */
  normaliseAddress?(raw: string): string | null
  /**
   * The provider's templates. With `message`, only the ones that message could
   * mean are needed. Must not throw.
   */
  listTemplates?(
    config: Record<string, unknown>,
    message?: Record<string, unknown>,
  ): Promise<TemplateList>
  callback?: ChannelCallback
}
