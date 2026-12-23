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

/** The mediums of the registered kinds, each once. `perUser` keeps those a kind with a `recipientTrait` sends on. */
export function listMediums(filter: { perUser?: boolean } = {}): string[] {
  const kinds = listChannels().filter(
    (adapter) => !filter.perUser || adapter.recipientTrait !== null,
  )
  return [...new Set(kinds.map((adapter) => adapter.medium))]
}

/** What a medium's messages are called in a sentence: "emails", "WhatsApp messages". */
export function messagesName(medium: string): string {
  const named = listChannels().find(
    (adapter) => adapter.medium === medium && adapter.messagesName,
  )
  return named?.messagesName ?? `${medium} messages`
}

/** Every registered kind, in the order the registry loads them. */
export function listChannels(): ChannelAdapter[] {
  return [...adapters.values()]
}
