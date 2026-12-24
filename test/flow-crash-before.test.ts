import { afterEach, it, vi } from 'vitest'
import { registerChannel } from '../src/worker/channels'
import { fakeIdempotentChannel } from './fixtures/fake-idempotent-channel'
import { crashEverywhere } from './flow-crash'

/** KWIK-2175 9.2. A file of its own, so it runs next to the others. */

registerChannel(fakeIdempotentChannel)

afterEach(() => {
  vi.unstubAllGlobals()
})

it(
  '9.2: a crash before any D1 call or queue write gives one run and one message per step',
  () => crashEverywhere('before'),
  60_000,
)
