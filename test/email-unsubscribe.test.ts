import { afterEach, expect, it, vi } from 'vitest'
import {
  createRuleOk,
  deliveryRows,
  drainAll,
  expectedDeliveryId,
  newEventId,
} from './rules'
import {
  type EmailSetup,
  emailsSent,
  linkOf,
  newEmailSetup,
  payloadOf,
} from './unsubscribe'
import { trackOk } from './waits'

/**
 * KWIK-1732 T1 (R1), the mocked part: what the `email_resend` kind asks Resend
 * to send. Nothing here reaches Resend.
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

/** One event through a rule with this message; the one request Resend got. */
async function sendOne(setup: EmailSetup, message: Record<string, unknown>) {
  const rule = await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: { subject: 'Welcome', ...message },
  })
  const eventId = await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: newEventId(),
    traits: { email: 'asha@example.com' },
  })
  await drainAll(setup)
  const [row] = await deliveryRows(setup.productId)
  expect(row).toMatchObject({
    id: await expectedDeliveryId(rule.id, eventId),
    status: 'sent',
  })
  const sent = emailsSent(setup.provider)
  expect(sent).toHaveLength(1)
  const link = linkOf(sent[0])
  // The link of this delivery: its product, medium and user, on the app's own address.
  expect(link).toMatch(/^https:\/\/catalyst\.kwiktwik\.com\/u\/[\w-]+\.[\w-]+$/)
  expect(payloadOf(link)).toEqual([setup.productId, 'email', 'u_1'])
  const json = sent[0]?.json as {
    html: string
    text?: string
    headers: Record<string, string>
  }
  expect(json.headers).toEqual({
    'List-Unsubscribe': `<${link}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  })
  return { link, html: json.html, text: json.text }
}

/** How many times `link` is in `body`. */
function count(body: string, link: string): number {
  return body.split(link).length - 1
}

it('T1: both headers carry the link, and the HTML and the text end with the footer link', async () => {
  const setup = await newEmailSetup()
  const { link, html, text } = await sendOne(setup, {
    html: '<p>Hello</p>',
    text: 'Hello',
  })
  expect(html.startsWith('<p>Hello</p>')).toBe(true)
  expect(html).toMatch(/<a href="[^"]+"[^>]*>Unsubscribe<\/a><\/p>$/)
  expect(html).toContain(`<a href="${link}"`)
  expect(count(html, link)).toBe(1)
  expect(text?.startsWith('Hello\n')).toBe(true)
  expect(text?.endsWith(link)).toBe(true)
  expect(count(text ?? '', link)).toBe(1)
})

it('T1: in a whole HTML document the footer is the last thing inside the body', async () => {
  const setup = await newEmailSetup()
  const { link, html } = await sendOne(setup, {
    html: '<html><body><p>Hello</p></body></html>',
  })
  expect(html).toMatch(/Unsubscribe<\/a><\/p>\s*<\/body><\/html>$/)
  expect(count(html, link)).toBe(1)
})

it("T1: with {{ unsubscribe_url }} in the rule's HTML the link is at that place and there is no footer", async () => {
  const setup = await newEmailSetup()
  const { link, html, text } = await sendOne(setup, {
    html: '<p><a href="{{ unsubscribe_url }}">No more</a></p><p>Bye</p>',
    text: 'Hello',
  })
  expect(html).toBe(`<p><a href="${link}">No more</a></p><p>Bye</p>`)
  expect(text).toBe('Hello')
})
