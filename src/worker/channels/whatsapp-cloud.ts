import { limits } from '../limits'
import { registerChannel } from './registry'
import type {
  ChannelAdapter,
  ChannelTemplate,
  SendResult,
  TemplateList,
  TemplateListProblem,
} from './types'
import {
  notNowCode,
  optedOutCode,
  receiveCallback,
  routes,
} from './whatsapp-cloud-callback'
import {
  componentsOf,
  pickerFields,
  readTemplate,
} from './whatsapp-cloud-templates'

/**
 * Kind `whatsapp_cloud`: sends an approved template through Meta's WhatsApp
 * Cloud API with the customer's own phone number id and token. With the
 * optional account id it also lists the templates; with the optional app
 * secret it reads Meta's delivery updates, `STOP` replies and the stops people
 * set inside WhatsApp.
 * What the customer needs and the result table: docs/CHANNELS.md.
 */

/** The Graph API version every call uses. Change it here only. */
export const graphApiVersion = 'v26.0'
const graphBase = `https://graph.facebook.com/${graphApiVersion}`

const detailChars = 500
const phoneDigits = { min: 8, max: 15 }

type WhatsAppConfig = {
  phoneNumberId: string
  accessToken: string
  businessAccountId: string
  marketingDelivery: boolean
}

function readConfig(config: Record<string, unknown>): WhatsAppConfig {
  return {
    phoneNumberId:
      typeof config.phone_number_id === 'string'
        ? config.phone_number_id.trim()
        : '',
    accessToken:
      typeof config.access_token === 'string' ? config.access_token.trim() : '',
    businessAccountId:
      typeof config.business_account_id === 'string'
        ? config.business_account_id.trim()
        : '',
    marketingDelivery: config.marketing_delivery === 'on',
  }
}

/**
 * The number as Meta wants it: digits only, country code first. Strips `+`,
 * spaces, dashes, dots and brackets; anything else, or fewer than 8 or more
 * than 15 digits, is `null`.
 */
export function normalisePhone(raw: string): string | null {
  const digits = raw.replace(/[\s+\-.()]/g, '')
  if (!/^\d+$/.test(digits)) return null
  if (digits.length < phoneDigits.min || digits.length > phoneDigits.max) {
    return null
  }
  return digits
}

/** Meta's error object, as much of it as Catalyst reads. */
type MetaError = { code: number | null; message: string; details: string }

type Answer =
  | { kind: 'status'; status: number; json: unknown; text: string }
  | { kind: 'timeout' }
  | { kind: 'network'; message: string }

async function call(
  url: string,
  token: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
  signal = AbortSignal.timeout(limits.sendTimeoutMs),
): Promise<Answer> {
  try {
    const response = await fetch(url, {
      method: init.method,
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const text = await response.text().catch(() => '')
    let json: unknown = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    return { kind: 'status', status: response.status, json, text }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.name === 'AbortError')
    ) {
      return { kind: 'timeout' }
    }
    return {
      kind: 'network',
      message: error instanceof Error ? error.message : 'unknown error',
    }
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function metaError(json: unknown): MetaError | null {
  const error = record(record(json)?.error)
  if (!error) return null
  const data = record(error.error_data)
  return {
    code: typeof error.code === 'number' ? error.code : null,
    message:
      typeof error.message === 'string' && error.message.trim() !== ''
        ? error.message.trim()
        : '',
    details:
      typeof data?.details === 'string'
        ? data.details.slice(0, detailChars)
        : '',
  }
}

/** Rate, throughput and temporary-outage codes: the same message may go later. */
const retryableCodes = new Set([
  2, // temporary downtime or overload
  4, // app call rate limit
  80007, // WhatsApp Business Account rate limit
  130429, // message throughput limit
  131000, // unknown error, retry
  131016, // service temporarily unavailable
  131048, // spam rate limit on this number
  131056, // too many messages to the same recipient
  133004, // server temporarily unavailable
])

/** Every later message on this channel fails too, whoever it is for: the token or the number no longer works. */
function isBrokenCode(code: number): boolean {
  return (
    code === 0 || // token invalidated
    code === 3 || // missing capability
    code === 10 || // permission not granted or removed
    code === 190 || // access token expired or revoked
    (code >= 200 && code <= 299) || // permission not granted or removed
    code === 33 || // business phone number deleted
    code === 368 || // account restricted for a policy violation
    code === 131005 || // permission not granted or removed
    code === 131031 // business account locked or disabled
  )
}

const timeoutSentence = `Meta did not answer within ${limits.sendTimeoutMs / 1000} seconds.`

function networkSentence(message: string): string {
  return `Meta could not be reached (${message}).`
}

/** What to do about the refusals a person can fix in the rule. Added to Meta's own message. */
const templateHints: Record<number, string> = {
  132000:
    'The rule gives another number of values than the template has. Choose the template again in the rule.',
  132001:
    'Check the template name and language in the rule, and that Meta approved it.',
  132012:
    'A value does not fit the template. Choose the template again in the rule.',
  132015: 'Meta paused this template. Choose another in the rule.',
  132016: 'Meta disabled this template. Choose another in the rule.',
}

/** Meta's own message, or a sentence with the status when it sent none. */
function metaSentence(status: number, error: MetaError | null): string {
  if (error?.message) return error.message
  return `Meta answered ${status}.`
}

/** The table in docs/CHANNELS.md, kind `whatsapp_cloud`. */
export function resultOf(answer: Answer, phone: string): SendResult {
  if (answer.kind === 'timeout') {
    return {
      ok: false,
      retryable: true,
      noAnswer: true,
      reason: timeoutSentence,
    }
  }
  if (answer.kind === 'network') {
    return {
      ok: false,
      retryable: true,
      noAnswer: true,
      reason: networkSentence(answer.message),
    }
  }
  const { status, json, text } = answer
  if (status >= 200 && status < 300) {
    const messages = record(json)?.messages
    const first = Array.isArray(messages) ? record(messages[0]) : null
    const id = typeof first?.id === 'string' ? first.id : null
    // Meta's own form of the number: it differs in a few countries (Brazil, Mexico).
    const contacts = record(json)?.contacts
    const contact = Array.isArray(contacts) ? record(contacts[0]) : null
    const address =
      typeof contact?.wa_id === 'string' ? normalisePhone(contact.wa_id) : null
    return {
      ok: true,
      providerMessageId: id,
      ...(address && address !== phone ? { providerAddress: address } : {}),
    }
  }
  const error = metaError(json)
  const hint = error?.code == null ? undefined : templateHints[error.code]
  const said = metaSentence(status, error)
  const reason = hint ? `${said.replace(/\.?$/, '.')} ${hint}` : said
  const detail =
    (error ? error.details : text.slice(0, detailChars)) || undefined
  const code = error?.code ?? null
  if (code !== null && isBrokenCode(code)) {
    return { ok: false, retryable: false, reason, detail, channelBroken: true }
  }
  const notNow = code === notNowCode ? { notNow: true as const } : {}
  if (
    (code !== null && retryableCodes.has(code)) ||
    status === 429 ||
    status >= 500
  ) {
    return {
      ok: false,
      retryable: true,
      reason,
      detail,
      ...notNow,
      // A gateway in front of Meta got no answer either.
      ...(status === 502 || status === 504 ? { noAnswer: true as const } : {}),
    }
  }
  if (status === 401) {
    return { ok: false, retryable: false, reason, detail, channelBroken: true }
  }
  const optedOut = code === optedOutCode ? { optedOut: true as const } : {}
  return { ok: false, retryable: false, reason, detail, ...notNow, ...optedOut }
}

function failure(answer: Answer): string | null {
  if (answer.kind === 'timeout') return timeoutSentence
  if (answer.kind === 'network') return networkSentence(answer.message)
  if (answer.status < 200 || answer.status >= 300) {
    return metaSentence(answer.status, metaError(answer.json))
  }
  return null
}

/** Why the business account cannot be read, and what the customer does next. */
function accountProblem(answer: Answer): TemplateListProblem | null {
  const detail = failure(answer)
  if (detail === null) return null
  const error = answer.kind === 'status' ? metaError(answer.json) : null
  const code = error?.code ?? null
  const status = answer.kind === 'status' ? answer.status : null
  if (code === 190 || code === 0 || (code === null && status === 401)) {
    return {
      title: 'The access token of this channel expired or was revoked.',
      next: [
        'In Meta Business Settings → System users, generate a new token with whatsapp_business_messaging and whatsapp_business_management.',
        'Paste it in this channel as the Access token and save.',
      ],
      action: 'edit_channel',
      detail,
    }
  }
  if (
    code === 3 ||
    code === 10 ||
    (code !== null && code >= 200 && code <= 299)
  ) {
    return {
      title: 'The access token may not read the templates of this account.',
      next: [
        'In Meta Business Settings → System users, give the user the WhatsApp account, then generate a new token that also has whatsapp_business_management.',
        'Paste it in this channel as the Access token and save.',
      ],
      action: 'edit_channel',
      detail,
    }
  }
  if (
    (code !== null && retryableCodes.has(code)) ||
    status === null ||
    status === 429 ||
    status >= 500
  ) {
    return {
      title:
        status === null || status >= 500
          ? 'Meta is not answering right now.'
          : 'Meta is limiting how often this account may be read.',
      next: ['Wait a few minutes, then try again. Nothing is wrong here.'],
      action: 'retry',
      detail,
    }
  }
  return {
    title: 'Meta does not find this WhatsApp Business Account.',
    next: [
      'Compare the WhatsApp Business Account ID in this channel with the one under WhatsApp → API Setup. It is not the phone number ID.',
      'If it is right, give the system user of the access token this WhatsApp account in Meta Business Settings.',
    ],
    action: 'edit_channel',
    detail,
  }
}

function dataOf(answer: Answer): unknown[] {
  const data = answer.kind === 'status' ? record(answer.json)?.data : null
  return Array.isArray(data) ? data : []
}

/** Where the next page starts, or `null` after the last one. */
function nextPage(answer: Answer): string | null {
  if (dataOf(answer).length < limits.templatesPerPage) return null
  const paging =
    answer.kind === 'status' ? record(record(answer.json)?.paging) : null
  const after = record(paging?.cursors)?.after
  return typeof after === 'string' && after !== '' ? after : null
}

const templateFields =
  'name,language,status,category,parameter_format,components,rejected_reason'

/** Every template of the account, or with `name` only those Meta finds by it. */
async function listTemplates(
  config: WhatsAppConfig,
  name: string | null,
): Promise<TemplateList> {
  if (config.businessAccountId === '') {
    return {
      ok: false,
      problem: {
        title:
          'Add the WhatsApp Business Account ID to choose from your approved templates.',
        next: [
          'Copy it from developers.facebook.com → your app → WhatsApp → API Setup.',
          'Paste it in this channel and save.',
        ],
        action: 'edit_channel',
        detail: null,
        setup: true,
      },
    }
  }
  const templates: ChannelTemplate[] = []
  let after: string | null = null
  for (let page = 0; page < limits.templatePages; page++) {
    const query = new URLSearchParams({
      fields: templateFields,
      limit: String(limits.templatesPerPage),
    })
    if (name) query.set('name', name)
    if (after) query.set('after', after)
    const answer = await call(
      `${graphBase}/${config.businessAccountId}/message_templates?${query}`,
      config.accessToken,
      { method: 'GET' },
    )
    const problem = accountProblem(answer)
    if (problem) return { ok: false, problem }
    for (const raw of dataOf(answer)) {
      const template = readTemplate(raw)
      if (template) templates.push(template)
    }
    after = nextPage(answer)
    if (!after) break
  }
  templates.sort((a, b) => a.id.localeCompare(b.id))
  return {
    ok: true,
    templates,
    truncated: after !== null,
    manageUrl: `https://business.facebook.com/wa/manage/message-templates/?waba_id=${config.businessAccountId}`,
  }
}

/**
 * Whether the template is in the marketing category now: Meta may move it. Kept
 * for some minutes, so a message does not cost a read each. When it cannot be
 * read the message goes the normal way.
 */
const categories = new Map<string, { marketing: boolean; until: number }>()

async function isMarketing(
  config: WhatsAppConfig,
  name: string,
  language: string,
  signal: AbortSignal,
): Promise<boolean> {
  const key = JSON.stringify([config.businessAccountId, name, language])
  const now = Date.now()
  const known = categories.get(key)
  if (known && known.until > now) return known.marketing
  const query = new URLSearchParams({
    fields: 'name,language,category',
    limit: String(limits.templatesPerPage),
    name,
  })
  const answer = await call(
    `${graphBase}/${config.businessAccountId}/message_templates?${query}`,
    config.accessToken,
    { method: 'GET' },
    AbortSignal.any([
      signal,
      AbortSignal.timeout(limits.templateCategory.timeoutMs),
    ]),
  )
  // Meta finds every name that has this one in it.
  const template = dataOf(answer)
    .map(record)
    .find((item) => item?.name === name && item.language === language)
  if (!template) return false
  const marketing = template.category === 'MARKETING'
  if (categories.size >= limits.templateCategory.kept) categories.clear()
  categories.set(key, {
    marketing,
    until: now + limits.templateCategory.keptMs,
  })
  return marketing
}

/**
 * Meta refused the message because the Marketing Messages API is not ready for
 * this account or template. Nothing was sent, so it can go the normal way.
 */
const setupCodes = new Set([
  131009, // a new template, not known there yet; a value that is wrong is refused again
  131055, // not allowed for this account or message
  134100, // only marketing templates
  134101, // the template is still being copied
  134102, // the template or the account is not eligible
])

function isSetupError(answer: Answer): boolean {
  const code = answer.kind === 'status' ? metaError(answer.json)?.code : null
  return code != null && setupCodes.has(code)
}

/** Whether the account has the number. A list longer than the pages read here is let through. */
async function numberInAccount(
  config: WhatsAppConfig,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let after: string | null = null
  for (let page = 0; page < limits.templatePages; page++) {
    const query = new URLSearchParams({
      fields: 'id',
      limit: String(limits.templatesPerPage),
    })
    if (after) query.set('after', after)
    const answer = await call(
      `${graphBase}/${config.businessAccountId}/phone_numbers?${query}`,
      config.accessToken,
      { method: 'GET' },
    )
    const problem = accountProblem(answer)
    if (problem) {
      return {
        ok: false,
        reason: [
          problem.title,
          ...problem.next.filter((step) => !step.startsWith('Paste it')),
          problem.detail ? `Meta said: ${problem.detail}` : '',
        ]
          .filter(Boolean)
          .join(' '),
      }
    }
    if (
      dataOf(answer).some((item) => record(item)?.id === config.phoneNumberId)
    ) {
      return { ok: true }
    }
    after = nextPage(answer)
    if (!after) {
      return {
        ok: false,
        reason:
          'This phone number does not belong to that WhatsApp Business Account. Copy both IDs from the same API Setup page.',
      }
    }
  }
  return { ok: true }
}

export const whatsappCloud: ChannelAdapter = {
  kind: 'whatsapp_cloud',
  medium: 'whatsapp',
  messagesName: 'WhatsApp messages',
  label: 'WhatsApp',
  recipientTrait: 'phone',
  idempotent: false,
  saysNotNow: true,
  routes,
  setup: [
    {
      need: 'A Meta app with a WhatsApp number',
      where:
        'Meta for Developers → My Apps → your app → WhatsApp. Its free test number is enough to try things out; it can message only the numbers you add there.',
      url: 'https://developers.facebook.com/apps',
    },
    {
      need: 'The phone number ID and the WhatsApp Business Account ID',
      where:
        'In that app, WhatsApp → API Setup, under the sending number. Neither is the phone number itself.',
    },
    {
      need: 'An access token that does not expire',
      where:
        'Business Settings → Users → System users: add one, give it the app and the WhatsApp account, and generate a token with whatsapp_business_messaging and whatsapp_business_management.',
      url: 'https://business.facebook.com/settings/system-users',
    },
    {
      need: 'An approved template',
      where:
        'WhatsApp Manager → Message templates. Meta lets a business start a chat only with a template it approved.',
      url: 'https://business.facebook.com/wa/manage/message-templates',
    },
    {
      need: 'The app secret, if you want delivery updates, STOP replies and the stops people set inside WhatsApp',
      where: 'In the same app, App settings → Basic. You can add it later.',
    },
  ],
  configFields: [
    {
      key: 'phone_number_id',
      label: 'Phone number ID',
      type: 'text',
      required: true,
      help: 'Meta App Dashboard → WhatsApp → API Setup, under the sending number. Not the phone number itself.',
    },
    {
      key: 'access_token',
      label: 'Access token',
      type: 'secret',
      required: true,
      help: 'A system user token from Meta Business Settings with whatsapp_business_messaging and whatsapp_business_management. The temporary token on API Setup expires in a day.',
    },
    {
      key: 'business_account_id',
      label: 'WhatsApp Business Account ID',
      type: 'text',
      required: false,
      help: 'On the same API Setup page. With it, you pick approved templates from a list instead of typing their names.',
    },
    {
      key: 'app_secret',
      label: 'App secret',
      type: 'secret',
      required: false,
      help: 'Meta App Dashboard → App settings → Basic. With it, Catalyst accepts delivery updates, STOP replies and the stops people set inside WhatsApp from Meta.',
    },
    {
      key: 'stop_words',
      label: 'More stop words',
      type: 'list',
      required: false,
      help: 'STOP, UNSUBSCRIBE and "Stop promotions" always work. Add replies in your language or the text of your own opt-out button, one per line.',
    },
    {
      key: 'marketing_delivery',
      label: 'Marketing delivery',
      type: 'select',
      required: false,
      options: [
        { value: 'off', label: 'Off' },
        { value: 'on', label: 'On' },
      ],
      help: "On: templates in the marketing category go through Meta's Marketing Messages API, which picks who is likely to read them. Other templates go the normal way. Accept its terms in WhatsApp Manager first; until then messages go the normal way too.",
    },
  ],
  messageFields: [
    {
      key: 'template_name',
      label: 'Template name',
      type: 'text',
      required: true,
      help: 'The name of a template Meta approved, as WhatsApp Manager shows it (for example order_shipped).',
    },
    {
      key: 'language',
      label: 'Language',
      type: 'text',
      required: true,
      help: 'The template language code, for example en_US or en.',
    },
    {
      key: 'body_params',
      label: 'Body parameters',
      type: 'list',
      required: false,
      help: 'One line per variable of the template body, in order: the first line fills {{1}}, the second {{2}}. Leave empty for a template with none.',
      templated: 'text',
    },
    ...pickerFields,
  ],

  async verify(raw) {
    const config = readConfig(raw)
    if (!/^\d+$/.test(config.phoneNumberId)) {
      return {
        ok: false,
        reason:
          'The phone number ID is the number Meta shows under API Setup, digits only. It is not the phone number.',
      }
    }
    if (config.accessToken === '') {
      return { ok: false, reason: 'Paste the access token.' }
    }
    if (config.businessAccountId && !/^\d+$/.test(config.businessAccountId)) {
      return {
        ok: false,
        reason: 'The WhatsApp Business Account ID is a number, digits only.',
      }
    }
    if (config.marketingDelivery && !config.businessAccountId) {
      return {
        ok: false,
        reason:
          'Marketing delivery needs the WhatsApp Business Account ID, to see which templates are marketing. Add it, or turn marketing delivery off.',
      }
    }
    const answer = await call(
      `${graphBase}/${config.phoneNumberId}`,
      config.accessToken,
      { method: 'GET' },
    )
    const reason = failure(answer)
    if (reason) return { ok: false, reason }
    return config.businessAccountId ? numberInAccount(config) : { ok: true }
  },

  async send({ config: raw, to, message }) {
    const config = readConfig(raw)
    const phone = to === null ? null : normalisePhone(to)
    if (phone === null) {
      return {
        ok: false,
        retryable: false,
        reason: 'invalid_address',
        detail: `"${to ?? ''}" is not a phone number with country code (${phoneDigits.min} to ${phoneDigits.max} digits).`,
      }
    }
    const built = componentsOf(message)
    if (!built.ok) {
      return { ok: false, retryable: false, reason: built.reason }
    }
    const name =
      typeof message.template_name === 'string'
        ? message.template_name.trim()
        : ''
    const language =
      typeof message.language === 'string' ? message.language.trim() : ''
    const body = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phone,
      type: 'template',
      template: {
        name,
        language: { code: language },
        // A template with no variables (hello_world) takes no components.
        ...(built.components.length > 0
          ? { components: built.components }
          : {}),
      },
    }
    // One limit for all calls: once `dispatch` gave up, nothing may go out.
    const signal = AbortSignal.timeout(limits.sendTimeoutMs)
    const post = (route: keyof typeof routes) =>
      call(
        `${graphBase}/${config.phoneNumberId}/${route}`,
        config.accessToken,
        { method: 'POST', body },
        signal,
      )
    if (!config.marketingDelivery)
      return resultOf(await post('messages'), phone)
    const through = (
      route: keyof typeof routes,
      answer: Answer,
    ): SendResult => {
      const result = resultOf(answer, phone)
      return result.ok ? { ...result, route } : result
    }
    if (await isMarketing(config, name, language, signal)) {
      const answer = await post('marketing_messages')
      // Not after a timeout: Meta may have taken it.
      if (!isSetupError(answer)) return through('marketing_messages', answer)
    }
    return through('messages', await post('messages'))
  },

  normaliseAddress: normalisePhone,

  listTemplates(raw, message) {
    const name =
      typeof message?.template_name === 'string' ? message.template_name : null
    return listTemplates(readConfig(raw), name)
  },

  callback: {
    does: 'Shows on Messages whether each one was delivered and read, and stops messages to a person who replies STOP or stops them in the messaging app.',
    reportsRead: true,
    usesToken: true,
    steps: [
      'Open developers.facebook.com → your app → WhatsApp → Configuration.',
      'Paste the callback URL and the verify token below, then choose "Verify and save".',
      'Under the fields on the same page, subscribe to "messages" and "user_preferences". The second one tells Catalyst who stopped or resumed marketing messages inside WhatsApp. If you set this up before with "messages" alone, add it once.',
    ],
    ifSilent: `If a message is delivered and nothing arrives here, your app is not subscribed to the WhatsApp account. Send POST ${graphBase}/<WhatsApp Business Account ID>/subscribed_apps once, with the access token of this channel.`,
    missing(config) {
      return typeof config.app_secret === 'string' && config.app_secret.trim()
        ? null
        : 'Add the App secret to this channel first. Without it Catalyst cannot tell that an update is from Meta, and refuses it.'
    },
    receive: (input) => receiveCallback(input, normalisePhone),
  },
}

registerChannel(whatsappCloud)
