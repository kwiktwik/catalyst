import type { Context } from 'hono'
import { html } from 'hono/html'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AppEnv } from '../http'

type PageContent = {
  title: string
  text: string
  button?: { label: string; action: string }
}

const styles = `
  body { margin: 0; background: #f3efe6; color: #1c1915; font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 26rem; margin: 0 auto; padding: 18vh 1.5rem 3rem; }
  h1 { margin: 0; font: 400 1.75rem/1.25 Georgia, serif; overflow-wrap: anywhere; }
  p { margin: 0.75rem 0 0; color: #3f3830; overflow-wrap: anywhere; }
  button { margin-top: 1.5rem; padding: 0.75rem 1.25rem; border: 0; border-radius: 6px; background: #1c1915; color: #f3efe6; font: inherit; font-weight: 500; cursor: pointer; }
  button:focus-visible { outline: 2px solid #1c1915; outline-offset: 3px; }
`

/** One small page with at most one button, a plain form post. `html` escapes every value. */
export function page(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  { title, text, button }: PageContent,
) {
  // The address holds the person's token: keep it out of caches, referrers and search.
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Robots-Tag', 'noindex')
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
<h1>${title}</h1>
<p>${text}</p>
${
  button
    ? html`<form method="post" action="${button.action}"><button type="submit">${button.label}</button></form>`
    : ''
}
</main>
</body>
</html>`,
    status,
  )
}
