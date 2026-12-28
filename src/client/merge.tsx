import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useId, useState } from 'react'
import { useNavigate } from 'react-router'
import type { MergePreview } from '../worker/services/merge-people'
import { api, unwrap } from './api'
import { plural } from './approval-parts'
import { personPath } from './paths'
import {
  Button,
  Callout,
  Detail,
  Details,
  Drawer,
  ErrorLine,
  formValue,
  inputLook,
  labelLook,
  SkeletonRows,
  useToast,
} from './ui'

/** What a merge will do, for the person who decides it: on a person's page and on an approval (docs/MERGE.md). */
export function MergeSummary({ preview }: { preview: MergePreview }) {
  const { traits, flows, unsubscribed, waiting } = preview
  const from = preview.from_user_id
  const into = preview.into_user_id
  return (
    <div className="space-y-3">
      <Details>
        <Detail label="This person ends">
          <span className="font-mono [overflow-wrap:anywhere]">{from}</span>
        </Detail>
        <Detail label="Becomes part of">
          <span className="font-mono [overflow-wrap:anywhere]">{into}</span>
        </Detail>
        <Detail label="Moves there">
          {plural(preview.events, 'event')},{' '}
          {plural(preview.messages, 'message')}
          {waiting > 0
            ? `, ${waiting} of them not sent yet: ${waiting === 1 ? 'it goes' : 'they go'} to the merged person`
            : ''}
        </Detail>
        <Detail label="Traits added">
          <span className="[overflow-wrap:anywhere]">
            {traits.added.join(', ') || 'None'}
          </span>
        </Detail>
        {traits.dropped.length > 0 ? (
          <Detail label="Traits lost">
            <span className="[overflow-wrap:anywhere]">
              {traits.dropped.join(', ')}
            </span>
            <p className="text-muted">
              Both have another value there, and the other person’s stays.
            </p>
          </Detail>
        ) : null}
        {flows.go_on.length > 0 ? (
          <Detail label="Goes on in">
            <span className="[overflow-wrap:anywhere]">
              {flows.go_on.join(', ')}
            </span>
          </Detail>
        ) : null}
        {flows.end.length > 0 ? (
          <Detail label="Ends in">
            <span className="[overflow-wrap:anywhere]">
              {flows.end.join(', ')}
            </span>
            <p className="text-muted">
              The other person is in there too, and their place stays.
            </p>
          </Detail>
        ) : null}
        {unsubscribed.length > 0 ? (
          <Detail label="Unsubscribes from">
            {unsubscribed
              .map((row) =>
                row.reach === 'marketing'
                  ? `${row.medium} (marketing)`
                  : row.medium,
              )
              .join(', ')}
            <p className="text-muted">
              The merged person gets no such messages any more.
            </p>
          </Detail>
        ) : null}
      </Details>
      <p>
        Whatever your app still sends for{' '}
        <span className="font-mono [overflow-wrap:anywhere]">{from}</span> is
        stored for{' '}
        <span className="font-mono [overflow-wrap:anywhere]">{into}</span>. This
        cannot be undone.
      </p>
    </div>
  )
}

function MergeDrawer({
  productId,
  userId,
  onClose,
}: {
  productId: string
  userId: string
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const toast = useToast()
  const field = useId()
  /** The other id as it was typed when its preview was asked for. */
  const [into, setInto] = useState('')
  const param = { id: productId, userId: encodeURIComponent(userId) }
  const route = api.products[':id'].users[':userId'].merge
  const preview = useQuery({
    queryKey: ['merge', productId, userId, into],
    queryFn: () => unwrap(route.$get({ param, query: { into_user_id: into } })),
    enabled: into !== '',
    retry: false,
    // What moves is read when it is asked for, never from before.
    gcTime: 0,
  })
  const merge = useMutation({
    mutationFn: (into_user_id: string) =>
      unwrap(route.$post({ param, json: { into_user_id } })),
    onSuccess: async (merged) => {
      toast(
        merged.finished
          ? 'Merged'
          : 'Merged. Older events and messages follow within 10 minutes.',
      )
      void queryClient.invalidateQueries({ queryKey: ['people', productId] })
      // First to the other person: this page has none any more.
      await navigate(personPath(productId, merged.user_id), { replace: true })
      onClose()
      await queryClient.invalidateQueries({ queryKey: ['user', productId] })
    },
  })
  const show = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const typed = formValue(event.currentTarget, 'into').trim()
    merge.reset()
    if (typed === into) void preview.refetch()
    else setInto(typed)
  }
  const error = preview.error?.message
  return (
    <Drawer title={`Merge "${userId}" into another person`} onClose={onClose}>
      <p className="text-muted">
        Only when both ids are the same human, like a guest who made an account.
        The other person stays, and this one becomes part of them.
      </p>
      <form onSubmit={show} className="space-y-3">
        <div>
          <label htmlFor={field} className={labelLook}>
            User id of the other person
          </label>
          <input
            id={field}
            name="into"
            required
            autoComplete="off"
            spellCheck={false}
            disabled={merge.isPending}
            // Another id needs another look at what moves.
            onChange={() => setInto('')}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${field}-error` : undefined}
            className={`${inputLook} font-mono`}
          />
          <div id={`${field}-error`}>
            <ErrorLine message={error} />
          </div>
        </div>
        <Button type="submit" variant="quiet" disabled={merge.isPending}>
          Show what will move
        </Button>
      </form>
      {into !== '' && preview.isPending ? <SkeletonRows /> : null}
      {into !== '' && preview.data && !error ? (
        <section aria-label="What will move" className="space-y-4">
          <MergeSummary preview={preview.data} />
          <Button
            disabled={merge.isPending || preview.isFetching}
            onClick={() => merge.mutate(preview.data.into_user_id)}
          >
            {merge.isPending ? 'Merging…' : 'Merge for good'}
          </Button>
          <ErrorLine message={merge.error?.message} />
        </section>
      ) : null}
    </Drawer>
  )
}

/** "Merge into another person…" on a person's page. */
export function MergePerson({
  productId,
  userId,
}: {
  productId: string
  userId: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="quiet" onClick={() => setOpen(true)}>
        Merge into another person…
      </Button>
      {open ? (
        <MergeDrawer
          productId={productId}
          userId={userId}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

/** The ids that were merged into this person, on their page. */
export function MergedIds({ ids, moving }: { ids: string[]; moving: boolean }) {
  if (ids.length === 0) return null
  return (
    <div className="space-y-2">
      <p className="text-muted [overflow-wrap:anywhere]">
        Merged into this person:{' '}
        <span className="font-mono">{ids.join(', ')}</span>
      </p>
      {moving ? (
        <Callout tone="idle">
          Older events and messages of a merged user id are still being moved
          here. They already count, and show within 10 minutes.
        </Callout>
      ) : null}
    </div>
  )
}
