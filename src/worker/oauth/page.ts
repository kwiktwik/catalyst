import type { Context } from 'hono'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AgentAccess } from '../db/schema'
import type { AppEnv } from '../http'
import { limits } from '../limits'
import { oauthPaths } from './server'

/**
 * The pages a person sees when an agent signs in: the question, and what went
 * wrong. The Worker writes them itself, without a script, so nothing of the
 * app has to run where access is given away. `html` escapes every value, which
 * matters here: the agent chose its own name.
 */

// The colours and sizes of src/client/styles.css. `html` escapes these too, so no quotes.
const styles = `
  * { box-sizing: border-box; }
  body { margin: 0; background: #f6f7f9; color: #171a21; font: 14px/20px ui-sans-serif, system-ui, -apple-system, Roboto, Arial, sans-serif; overflow-wrap: anywhere; }
  main { max-width: 512px; margin: 0 auto; padding: 40px 16px; }
  .brand { margin: 0 0 16px; font-size: 16px; font-weight: 600; }
  .card { padding: 24px; border: 1px solid #dfe3ea; border-radius: 8px; background: #fff; }
  h1 { margin: 0; font-size: 24px; line-height: 32px; font-weight: 600; }
  p { margin: 12px 0 0; }
  .muted { color: #586070; }
  .warn { padding: 12px; border-radius: 6px; background: #fcf0d2; color: #7a5000; }
  fieldset { margin: 20px 0 0; padding: 0; border: 0; min-width: 0; }
  legend, .label { display: block; padding: 0; margin: 0 0 4px; font-weight: 500; }
  .field { margin-top: 20px; }
  select, input[type=text] { width: 100%; height: 40px; padding: 0 12px; border: 1px solid #868e9c; border-radius: 6px; background: #fff; color: inherit; font: inherit; }
  .choice { display: flex; align-items: flex-start; gap: 8px; padding: 6px 0; }
  .choice input { margin: 3px 0 0; flex: none; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 24px; }
  button { min-height: 40px; padding: 0 16px; border: 1px solid #2b4fc7; border-radius: 6px; background: #2b4fc7; color: #fff; font: inherit; font-weight: 500; cursor: pointer; }
  button.quiet { border-color: #868e9c; background: #fff; color: #171a21; }
  :focus-visible { outline: 2px solid #2b4fc7; outline-offset: 2px; }
`

type Html = ReturnType<typeof html>

function shell(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  title: string,
  body: Html,
) {
  c.header('Cache-Control', 'no-store')
  // `no-referrer` would take the `Origin` off the form, which the answer checks.
  c.header('Referrer-Policy', 'same-origin')
  c.header('X-Robots-Tag', 'noindex')
  c.header('X-Frame-Options', 'DENY')
  // No `form-action`: browsers hold every redirect after the form to it, and an
  // agent's own page may lead on to another host.
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  )
  return c.html(
    html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${styles}</style>
</head>
<body>
<main>
<p class="brand">Catalyst</p>
<div class="card">
<h1>${title}</h1>
${body}
</div>
</main>
</body>
</html>`,
    status,
  )
}

/** Something went wrong, and the browser is not sent anywhere. */
export function problemPage(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  title: string,
  text: string,
) {
  return shell(c, status, title, html`<p>${text}</p>`)
}

const accessChoices: Record<AgentAccess, { label: string; text: string }> = {
  read: {
    label: 'Read',
    text: 'Look at rules, flows, channels, events, messages and people, and explain them.',
  },
  build: {
    label: 'Build',
    text: 'Also set things up: write rules and flows that are off, and turn them off. What sends real messages or deletes something waits until you approve it.',
  },
}

export type Question = {
  /** What the agent calls itself. */
  name: string
  /** The host its access is sent to, or this computer. */
  sendsTo: { host: string; thisComputer: boolean }
  email: string
  products: { id: string; name: string }[]
  /** Ties the answer to this page and this browser, once. */
  handle: string
}

/** "Connect <agent> to Catalyst?": one product, Read or Build, Allow or Cancel. */
export function questionPage(c: Context<AppEnv>, question: Question) {
  const { name, sendsTo, email, products, handle } = question
  const only = products.length === 1
  return shell(
    c,
    200,
    `Connect ${name} to Catalyst?`,
    html`<p class="muted">You are logged in as ${email}. The agent gave this name itself; Catalyst has not checked it.</p>
<p>Access is sent to <strong>${sendsTo.host}</strong>${
      sendsTo.thisComputer ? ', a program on this computer.' : '.'
    }</p>
<p class="warn">Go on only if you started this from your agent just now.</p>
<form method="post" action="${oauthPaths.authorize}">
<input type="hidden" name="handle" value="${handle}">
${
  products.length > 0
    ? html`<div class="field">
<label class="label" for="product">Product</label>
<select id="product" name="product" required>
${only ? '' : html`<option value="">Choose one</option>`}
${products.map((one) => html`<option value="${one.id}">${one.name}</option>`)}
</select>
</div>`
    : html`<div class="field">
<label class="label" for="product-name">What is your product called?</label>
<input type="text" id="product-name" name="product_name" required maxlength="${limits.productName.max}">
</div>`
}
<fieldset>
<legend>What the agent may do</legend>
${Object.entries(accessChoices).map(
  ([id, choice]) => html`<label class="choice">
<input type="radio" name="access" value="${id}" required>
<span><strong>${choice.label}</strong><br><span class="muted">${choice.text}</span></span>
</label>`,
)}
</fieldset>
<p class="muted">Email addresses, phone numbers and unsubscribe links are hidden from it. User ids and any other personal data in events and traits are not, unless you list them under Sensitive values in Settings. You can revoke it on the Agents screen at any time.</p>
<div class="actions">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="cancel" class="quiet" formnovalidate>Cancel</button>
</div>
</form>`,
  )
}
