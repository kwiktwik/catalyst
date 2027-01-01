import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import type {
  ChangedBy,
  ChangedSince,
  LastChange,
} from '../worker/services/changes'
import { ApiError, api, unwrap } from './api'
import { plural } from './approval-parts'
import { useMe } from './auth'
import { HeldList, useLiveList } from './live-list'
import {
  Button,
  Callout,
  type Column,
  ErrorLine,
  ErrorState,
  formatTime,
  SkeletonRows,
  Table,
  useConfirm,
} from './ui'

/**
 * Who changed what (docs/CHANGES.md): the line on a rule, "Recent changes" on
 * Agents, and what a screen does when someone else was faster (`409 changed`).
 */

/** "you" for the person who is looking. */
export function useWho() {
  const me = useMe().data
  return (by: ChangedBy | null): string => {
    if (!by) return 'someone'
    if (by.type === 'agent') return `the agent ${by.name}`
    return by.name === me?.email ? 'you' : by.name
  }
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** "Last changed by you, 24 Dec, 14:03". A rule from before the log has only its time. */
export function LastChanged({
  change,
  updatedAt,
}: {
  change: LastChange | null
  updatedAt: string
}) {
  const who = useWho()
  return (
    <p className="text-xs text-muted [overflow-wrap:anywhere]">
      {change
        ? `Last changed by ${who(change.by)}, ${formatTime(change.at)}`
        : `Last changed ${formatTime(updatedAt)}`}
    </p>
  )
}

/** In an editor that took over what someone else saved, because nothing was unsaved in it. */
export function ChangedByOther({
  what,
  change,
  onSeen,
}: {
  what: 'flow'
  change: LastChange
  onSeen: () => void
}) {
  const who = useWho()
  return (
    <Callout
      tone="idle"
      role="status"
      action={
        <Button variant="quiet" onClick={onSeen}>
          OK
        </Button>
      }
    >
      Changed by {who(change.by)}, {formatTime(change.at)}. You see the {what}{' '}
      as it is now.
    </Callout>
  )
}

/** What a `409 changed` says, `null` for every other error. */
export function conflictOf(error: Error | null): ChangedSince | null {
  return error instanceof ApiError && error.code === 'changed'
    ? (error.body as ChangedSince)
    : null
}

/**
 * In an editor whose save was refused because someone else saved first. Not a
 * dialog: Escape must not decide between two people's work.
 */
export function EditConflict({
  what,
  error,
  onLoad,
  onKeep,
}: {
  what: 'rule' | 'flow' | 'channel'
  /** Of the save. Nothing shows for another error. */
  error: Error | null
  /** Reads theirs and puts it in the form. */
  onLoad: () => Promise<unknown>
  /** Saves the form over `revision`, theirs. */
  onKeep: (revision: number) => void
}) {
  const who = useWho()
  const load = useMutation({ mutationFn: onLoad })
  const conflict = conflictOf(error)
  if (!conflict) return null
  return (
    <div className="mt-4 space-y-2">
      <Callout
        tone="warn"
        role="alert"
        action={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="quiet"
              disabled={load.isPending}
              onClick={() => load.mutate()}
            >
              Load theirs
            </Button>
            <Button
              variant="quiet"
              disabled={load.isPending}
              onClick={() => onKeep(conflict.revision)}
            >
              Keep mine
            </Button>
          </div>
        }
      >
        Not saved. {capital(who(conflict.changed_by))} changed this {what} on{' '}
        {formatTime(conflict.changed_at)}, after it was opened here. Load theirs
        and lose what you changed, or keep yours and replace theirs.
      </Callout>
      <ErrorLine message={load.error?.message} />
    </div>
  )
}

/**
 * For an action with one button, like Delete. It runs with the revision the
 * screen shows; when that is no longer the stored one it asks, and runs again
 * or answers `null`. The caller then reads the list again.
 */
export function useAskOnConflict() {
  const confirm = useConfirm()
  const who = useWho()
  return async <T,>(
    target: { name: string; revision: number },
    /** The button, like "Delete". */
    action: string,
    run: (revision: number) => Promise<T>,
  ): Promise<T | null> => {
    let { revision } = target
    for (;;) {
      try {
        return await run(revision)
      } catch (error) {
        const conflict = conflictOf(error instanceof Error ? error : null)
        if (!conflict) throw error
        const yes = await confirm({
          title: `"${target.name}" was changed`,
          body: `${capital(who(conflict.changed_by))} changed it on ${formatTime(conflict.changed_at)}, after this screen read it.`,
          confirm: `${action} anyway`,
          cancel: 'Load theirs',
        })
        if (!yes) return null
        revision = conflict.revision
      }
    }
  }
}

type Change = InferResponseType<
  (typeof api.products)[':id']['changes']['$get'],
  200
>['changes'][number]

const targetWords: Record<Change['target'], string> = {
  product: 'the product',
  rule: 'rule',
  flow: 'flow',
  channel: 'channel',
  write_key: 'write key',
  agent_key: 'agent key',
  user: 'a person',
}

const actionWords: Record<Change['action'], string> = {
  created: 'Created',
  edited: 'Edited',
  turned_on: 'Turned on',
  turned_off: 'Turned off',
  deleted: 'Deleted',
  revoked: 'Revoked',
  unsubscribed: 'Unsubscribed',
  resubscribed: 'Resubscribed',
  removed: 'Removed',
  allowed: 'Allowed',
  paused: 'Paused',
  resumed: 'Resumed',
  merged: 'Merged',
  offered: 'Offered',
  offer_cancelled: 'Cancelled the move of',
  offer_declined: 'Declined',
  moved: 'Moved',
}

const fieldWords: Record<string, string> = {
  event_name: 'event',
  wait_seconds: 'wait',
  unless_event: '"unless" event',
  channel_id: 'channel',
  retry_hours: 'retries',
  transactional: 'kind of message',
  enabled: 'on or off',
}

/** `Edited rule "Welcome": message, wait` */
function changeSentence({ action, target, user_id, details }: Change): string {
  if (target === 'user') {
    const person = user_id ?? 'a person who was deleted'
    if (action === 'deleted') return 'Deleted a person'
    if (action === 'removed') {
      return `Removed ${person} from the flow${details.name ? ` "${details.name}"` : ''}`
    }
    if (action === 'allowed') {
      return `Allowed the address of ${person} again${details.medium ? ` on ${details.medium}` : ''}, after it bounced`
    }
    if (action === 'merged') {
      return `Merged ${details.merged_user_id ?? 'a person'} into ${person}`
    }
    const word = action === 'resubscribed' ? 'to' : 'from'
    return `${actionWords[action]} ${person}${details.medium ? ` ${word} ${details.reach === 'marketing' ? 'marketing on ' : ''}${details.medium}` : ''}`
  }
  const name = details.name ? ` "${details.name}"` : ''
  if (target === 'product') {
    if (details.fields?.includes('message_events')) {
      return 'Changed where message events go'
    }
    if (details.fields?.includes('message_cap')) {
      return `Changed the message cap on ${details.medium}`
    }
    if (details.fields?.includes('sensitive_keys')) {
      const parts = [
        ...(details.added ? [`added ${details.added.join(', ')}`] : []),
        ...(details.removed ? [`took off ${details.removed.join(', ')}`] : []),
      ]
      return `Changed the sensitive values: ${parts.join('; ')}`
    }
    if (details.fields?.includes('retention')) {
      return `Changed how long data is kept: events ${details.event_days} days, messages ${details.message_days} days`
    }
    if (action === 'offered' || action === 'offer_cancelled') {
      return `${actionWords[action]} the product${name} to ${details.to}`
    }
    if (action === 'offer_declined') {
      return `Declined to take the product${name} from ${details.from}`
    }
    if (action === 'moved') {
      return `Moved the product${name} from ${details.from} to ${details.to}`
    }
    return action === 'edited'
      ? `Renamed the product to${name}`
      : `${actionWords[action]} the product${name}`
  }
  const fields = details.fields?.map((field) => fieldWords[field] ?? field)
  return `${actionWords[action]} ${targetWords[target]}${name}${fields?.length ? `: ${fields.join(', ')}` : ''}${
    details.transactional
      ? `, with ${plural(details.transactional, 'transactional message')}`
      : ''
  }`
}

/** Everything people and agents changed in this product, newest first. */
export function RecentChanges({ productId }: { productId: string }) {
  const who = useWho()
  /** An approved request is the person's change, and says which agent wanted it. */
  const whoAsked = ({ by, details }: Change) =>
    `${who(by)}${details.asked_by ? `, asked by the agent ${details.asked_by}` : ''}`
  const list = useLiveList<Change>({
    queryKey: ['changes', productId],
    read: async (before) => {
      const page = await unwrap(
        api.products[':id'].changes.$get({
          param: { id: productId },
          query: before ? { before } : {},
        }),
      )
      return { rows: page.changes, next: page.next_before }
    },
    sortedBy: ({ at, id }) => [at, id],
  })
  const changes = list.data?.rows ?? []
  const columns: Column<Change>[] = [
    {
      label: 'Change',
      cell: (change) => (
        <>
          <p className="[overflow-wrap:anywhere]">{changeSentence(change)}</p>
          <p className="text-xs text-muted [overflow-wrap:anywhere] md:hidden">
            by {whoAsked(change)}
          </p>
        </>
      ),
    },
    {
      label: 'By',
      width: 'md:w-60',
      wideOnly: true,
      cell: (change) => (
        <span className="[overflow-wrap:anywhere]">
          {capital(whoAsked(change))}
        </span>
      ),
    },
    {
      label: 'When',
      width: 'w-28 md:w-48',
      cell: (change) => formatTime(change.at),
    },
  ]
  return (
    <section>
      <h2 className="text-base font-semibold">Recent changes</h2>
      <p className="mt-1 text-muted">
        {list.data && changes.length === 0
          ? 'Nothing was changed yet.'
          : 'What people and agents set up, edited or removed, newest first.'}
      </p>
      <div className="mt-3 space-y-3">
        {list.isPending ? <SkeletonRows /> : null}
        {list.error ? (
          <ErrorState
            message={list.error.message}
            onRetry={() => list.refetch()}
          />
        ) : null}
        <HeldList list={list} />
        {changes.length > 0 ? (
          <Table
            label="Recent changes"
            columns={columns}
            rows={changes}
            rowKey={(change) => change.id}
          />
        ) : null}
        {list.hasNextPage ? (
          <Button
            variant="quiet"
            disabled={list.isFetchingNextPage}
            onClick={() => list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? 'Loading…' : 'Older'}
          </Button>
        ) : null}
      </div>
    </section>
  )
}

/** Reads a list again for "Load theirs". Unlike `invalidateQueries`, it fails when the read does. */
export function useReadAgain() {
  const queryClient = useQueryClient()
  return <T,>(query: {
    queryKey: readonly unknown[]
    queryFn: () => Promise<T>
  }) => queryClient.fetchQuery({ ...query, staleTime: 0 })
}
