import type { Field, SendInput } from './types'

/**
 * What the kinds that send an email have in common, whoever the provider is:
 * the message a person writes, the unsubscribe link in it, and what an address
 * looks like. A message can move from one of these kinds to another as it is,
 * because they share `emailMessageFields`.
 */

const addressPattern = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/

/** `true` for a value shaped like one email address. */
export function isEmailAddress(value: string): boolean {
  return addressPattern.test(value)
}

/** `address@domain` or `Name <address@domain>`, in its parts, the name without quotes around it. `null` when it is neither. */
export function parseSender(
  value: string,
): { name: string | null; address: string } | null {
  if (isEmailAddress(value)) return { name: null, address: value }
  const [, name, inside] = /^([^<>]+)<([^<>]+)>$/.exec(value) ?? []
  const address = inside?.trim() ?? ''
  return name !== undefined && isEmailAddress(address)
    ? { name: name.trim().replace(/^"(.*)"$/, '$1') || null, address }
    : null
}

/** One spelling per address: lower case. `null` when it is not an address. */
export function normaliseEmail(raw: string): string | null {
  const address = raw.trim().toLowerCase()
  return isEmailAddress(address) ? address : null
}

/** What is wrong with the From and Reply-to of a channel, as one sentence, or `null`. */
export function senderProblem(from: string, replyTo: string): string | null {
  if (!parseSender(from)) {
    return 'Write From as Name <address@your-domain> or address@your-domain.'
  }
  if (replyTo !== '' && !isEmailAddress(replyTo)) {
    return 'Reply-to must be one email address.'
  }
  return null
}

export const emailMessageFields: Field[] = [
  {
    key: 'subject',
    label: 'Subject',
    type: 'text',
    required: true,
    templated: 'text',
  },
  {
    key: 'html',
    label: 'HTML body',
    type: 'textarea',
    required: true,
    help: 'Values from the event are HTML-escaped.',
    templated: 'html',
  },
  {
    key: 'text',
    label: 'Plain text body',
    type: 'textarea',
    required: false,
    help: 'Shown by mail apps that do not show HTML.',
    templated: 'text',
  },
]

/**
 * The unsubscribe footer on the HTML and the text. None when the rule's own
 * HTML already shows the link (`{{ unsubscribe_url }}`, rendered by now).
 */
function withFooter(
  html: string,
  text: string,
  url: string,
): { html: string; text: string } {
  if (html.includes(url)) return { html, text }
  const line = `<p style="margin:24px 0 0;font-size:12px;color:#6b6b6b">Don't want these emails? <a href="${url}" style="color:#6b6b6b">Unsubscribe</a></p>`
  const bodyEnd = html.toLowerCase().lastIndexOf('</body>')
  return {
    html:
      bodyEnd === -1
        ? `${html}\n${line}`
        : `${html.slice(0, bodyEnd)}${line}\n${html.slice(bodyEnd)}`,
    // An empty text stays empty: a provider that writes one from the HTML then has the footer too.
    text:
      text.trim() === '' || text.includes(url)
        ? text
        : `${text}\n\nDon't want these emails? Unsubscribe: ${url}`,
  }
}

/** The parts of the request that hold the message. Without a link (a transactional email) there is no header and no footer. */
export function emailContent({
  message,
  unsubscribeUrl,
}: Pick<SendInput, 'message' | 'unsubscribeUrl'>): {
  subject: string
  html: string
  text?: string
  headers?: Record<string, string>
} {
  const written = (value: unknown) => (typeof value === 'string' ? value : '')
  const html = written(message.html)
  const text = written(message.text)
  const content = unsubscribeUrl
    ? withFooter(html, text, unsubscribeUrl)
    : { html, text }
  return {
    subject: written(message.subject),
    html: content.html,
    ...(content.text.trim() === '' ? {} : { text: content.text }),
    ...(unsubscribeUrl
      ? {
          // RFC 8058: the mail app's own Unsubscribe button posts to the link.
          headers: {
            'List-Unsubscribe': `<${unsubscribeUrl}>`,
            'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
          },
        }
      : {}),
  }
}

/** The answer for a trait that is not an address: the provider is not called. */
export function invalidAddress(address: string) {
  return {
    ok: false as const,
    retryable: false,
    reason: 'invalid_address',
    detail: `"${address}" is not an email address.`,
  }
}
