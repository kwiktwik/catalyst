import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cloudflareCases, emailCases, whatsappCases } from './provider-cases'

/**
 * KWIK-1730 T11: docs/CHANNELS.md has a section per kind, and every answer the
 * mapping tests send (test/provider-cases.ts, T5 and T8) is a row of that
 * kind's result table. Runs in node: it reads the file.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const doc = readFileSync(path.join(root, 'docs/CHANNELS.md'), 'utf8')

/** The text from `## Kind \`<kind>\`` to the next `## ` heading. */
function section(kind: string): string {
  const start = doc.indexOf(`## Kind \`${kind}\``)
  if (start === -1)
    throw new Error(`docs/CHANNELS.md has no section for ${kind}`)
  const next = doc.indexOf('\n## ', start + 1)
  return doc.slice(start, next === -1 ? undefined : next)
}

/** The table rows under `### Result mapping` in a section. */
function resultTable(text: string): string {
  const start = text.indexOf('### Result mapping')
  if (start === -1) throw new Error('no "### Result mapping" heading')
  const next = text.indexOf('\n### ', start + 1)
  return text
    .slice(start, next === -1 ? undefined : next)
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .join('\n')
}

describe.each([
  {
    kind: 'whatsapp_cloud',
    cases: whatsappCases,
    needs: [
      'Phone number ID',
      'Access token',
      'approved template',
      '`body_params`',
      '`phone`',
    ],
  },
  {
    kind: 'email_resend',
    cases: emailCases,
    needs: ['verified domain', 'API key', '**From**', '`email`'],
  },
  {
    kind: 'email_cloudflare',
    cases: cloudflareCases,
    needs: ['Account ID', 'API token', '**From**', '`email`', 'queue'],
  },
])('T11: docs/CHANNELS.md, kind $kind', ({ kind, cases, needs }) => {
  const text = section(kind)
  const table = resultTable(text)

  it('says what the customer needs and which trait it reads', () => {
    for (const phrase of needs) expect(text).toContain(phrase)
  })

  it.each(cases)('the result table has a row for $name ($docToken)', (c) => {
    expect(table).toContain(c.docToken)
  })
})
