import type { ChannelAdapter } from './types'

const adapters = new Map<string, ChannelAdapter>()

/**
 * Adds a kind. Each adapter file calls this once, at its end. Import the
 * registry from `channels/index.ts`, which loads every adapter file; this file
 * alone holds no kinds.
 *
 * A second registration of the same `kind` replaces the first: `vite dev`
 * runs an edited adapter file again while this map lives on.
 */
export function registerChannel(adapter: ChannelAdapter): void {
  adapters.set(adapter.kind, adapter)
}

/** The adapter of a kind, or `null` when no file registers it. */
export function getChannel(kind: string): ChannelAdapter | null {
  return adapters.get(kind) ?? null
}

/** Every registered kind, in the order the registry loads them. */
export function listChannels(): ChannelAdapter[] {
  return [...adapters.values()]
}
