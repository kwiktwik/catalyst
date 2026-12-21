import type { ChannelAdapter, SendResult } from '../../src/worker/channels'

/**
 * A kind whose provider dedupes on the idempotency key, like Resend (KWIK-1728).
 * `test/fixtures/fake-channel.ts` is the kind that is not idempotent.
 *
 * The provider keeps one message per key: a second `send` with a key it has
 * seen is accepted with the first message's id and records nothing new. A
 * test reads `fakeProvider.messages` for what a person would have received.
 * Only the files that need it register it (`registerChannel`), so the kind
 * list other files check is unchanged.
 */

export type ProviderMessage = {
  key: string
  to: string | null
  message: Record<string, unknown>
  providerMessageId: string
}

export const fakeProvider = {
  /** One entry per idempotency key the provider accepted. */
  messages: new Map<string, ProviderMessage>(),
  /** Every `send` call, repeats included, in order: the key it carried. */
  calls: [] as string[],
  reset(): void {
    this.messages.clear()
    this.calls.length = 0
  },
}

export const fakeIdempotentChannel: ChannelAdapter = {
  kind: 'fake_idem',
  medium: 'fake_idem',
  label: 'Fake idempotent channel',
  recipientTrait: 'fake_id',
  idempotent: true,
  configFields: [
    { key: 'account', label: 'Account name', type: 'text', required: true },
    { key: 'token', label: 'Access token', type: 'secret', required: true },
  ],
  messageFields: [
    {
      key: 'text',
      label: 'Text',
      type: 'textarea',
      required: true,
      templated: 'text',
    },
  ],

  async verify() {
    return { ok: true }
  },

  async send({ deliveryId, to, message }): Promise<SendResult> {
    fakeProvider.calls.push(deliveryId)
    const seen = fakeProvider.messages.get(deliveryId)
    if (seen) return { ok: true, providerMessageId: seen.providerMessageId }
    const providerMessageId = `fidem_${fakeProvider.messages.size + 1}`
    fakeProvider.messages.set(deliveryId, {
      key: deliveryId,
      to,
      message,
      providerMessageId,
    })
    return { ok: true, providerMessageId }
  },
}
