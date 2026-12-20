declare global {
  var __GIT_SHA__: string
}

// Vite replaces `__GIT_SHA__` at build time. The Vitest pool does not.
globalThis.__GIT_SHA__ = 'test'

export { default } from '../src/worker/index'
