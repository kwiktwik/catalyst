import { registerChannel } from '../src/worker/channels'
import { fakeChannel } from './fixtures/fake-channel'

// The one line that adds the T8 kind for every Vitest file (docs/CHANNELS.md, "Add a kind").
registerChannel(fakeChannel)
