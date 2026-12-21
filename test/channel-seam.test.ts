import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** `grep -rniw webhook <args>`, the lines it prints (grep exits 1 on no match). */
function grepWebhook(...args: string[]): string[] {
  try {
    const out = execFileSync('grep', ['-rniw', 'webhook', ...args], {
      cwd: root,
      encoding: 'utf8',
    })
    return out.split('\n').filter(Boolean)
  } catch (error) {
    if ((error as { status?: number }).status === 1) return []
    throw error
  }
}

it('T1: no file under src outside src/worker/channels names the webhook kind', () => {
  expect(grepWebhook('src', '--exclude-dir=channels')).toEqual([])
})

it('T1: inside src/worker/channels only webhook.ts and the one registry line name it', () => {
  const lines = grepWebhook('src/worker/channels')
  const outside = lines.filter(
    (line) => !line.startsWith('src/worker/channels/webhook.ts:'),
  )
  expect(outside).toEqual([
    expect.stringMatching(
      /^src\/worker\/channels\/index\.ts:\d+:import '\.\/webhook'$/,
    ),
  ])
})
