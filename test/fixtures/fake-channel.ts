import type { ChannelAdapter, SendResult } from '../../src/worker/channels'

/**
 * A second channel kind, written by following docs/CHANNELS.md only (T8 of
 * KWIK-1724). The test setup registers it with one `registerChannel` call; no
 * file under `src/` knows it.
 *
 * Its answers are chosen by the values a test types:
 * - `verify` refuses a token of `expired` with "token expired" (T9).
 * - `send` with the message's Outcome set to `broken` returns `channelBroken` (T7).
 */

export type FakeCall =
  | { type: 'verify'; config: Record<string, unknown> }
  | {
      type: 'send'
      deliveryId: string
      config: Record<string, unknown>
      to: string | null
      message: Record<string, unknown>
    }

/** Every call the kind received, in order. A Vitest file reads and clears it. */
export const fakeCalls: FakeCall[] = []

export const fakeChannel: ChannelAdapter = {
  kind: 'fake',
  medium: 'fake',
  label: 'Fake channel',
  recipientTrait: 'fake_id',
  idempotent: false,
  configFields: [
    {
      key: 'account',
      label: 'Account name',
      type: 'text',
      required: true,
      help: 'Any name.',
    },
    {
      key: 'token',
      label: 'Access token',
      type: 'secret',
      required: true,
      help: 'Type "expired" to see a refused connect.',
    },
  ],
  messageFields: [
    {
      key: 'outcome',
      label: 'Outcome',
      type: 'select',
      required: true,
      options: [
        { value: 'sent', label: 'Deliver it' },
        { value: 'broken', label: 'Token revoked' },
      ],
    },
    { key: 'tags', label: 'Tags', type: 'list', required: false },
  ],

  async verify(config) {
    fakeCalls.push({ type: 'verify', config })
    if (config.token === 'expired') {
      return { ok: false, reason: 'token expired' }
    }
    return { ok: true }
  },

  async send({ deliveryId, config, to, message }): Promise<SendResult> {
    fakeCalls.push({ type: 'send', deliveryId, config, to, message })
    if (message.outcome === 'broken') {
      return {
        ok: false,
        retryable: false,
        reason: 'token revoked',
        channelBroken: true,
      }
    }
    return { ok: true, providerMessageId: `fake_${deliveryId}` }
  },
}
