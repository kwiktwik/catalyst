import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import { useState } from 'react'
import { NavLink, Outlet, useNavigate } from 'react-router'
import { limits } from '../../worker/limits'
import { ApiError, api, unwrap } from '../api'
import { plural } from '../approval-parts'
import {
  Button,
  Callout,
  CopyButton,
  cardLook,
  Detail,
  Details,
  ErrorLine,
  ErrorState,
  errorFor,
  Field,
  formatTime,
  formValue,
  inputLook,
  labelLook,
  PageHeader,
  SkeletonRows,
  useConfirm,
  useToast,
} from '../ui'
import { productKey, useProductId } from './Product'
import { productsKey } from './Products'

const messageCapsKey = (id: string) => ['message-caps', id]
const sensitiveKeysKey = (id: string) => ['sensitive-keys', id]
const settingsKey = (id: string) => ['settings', id]
const retentionKey = (id: string) => ['retention', id]
const moveKey = (id: string) => ['move', id]
const messageEventsKey = (id: string) => ['message-events', id]

const card = `${cardLook} p-4 sm:p-6`

function RenameForm({ id, name }: { id: string; name: string }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const rename = useMutation({
    mutationFn: (newName: string) =>
      unwrap(
        api.products[':id'].$patch({ param: { id }, json: { name: newName } }),
      ),
    onSuccess: async ({ product }) => {
      queryClient.setQueryData(
        productKey(id),
        (old: object | undefined) => old && { ...old, product },
      )
      toast('Saved')
      await queryClient.invalidateQueries({ queryKey: productsKey })
    },
  })
  return (
    <form
      noValidate
      className={`${card} space-y-4`}
      onSubmit={(event) => {
        event.preventDefault()
        rename.mutate(formValue(event.currentTarget, 'name'))
      }}
    >
      <Field
        label="Product name"
        name="name"
        defaultValue={name}
        error={errorFor(rename.error, 'name')}
      />
      <Button type="submit" disabled={rename.isPending}>
        Save
      </Button>
      <ErrorLine message={errorFor(rename.error, null)} />
    </form>
  )
}

function DataKept({ id }: { id: string }) {
  const settings = useQuery({
    queryKey: settingsKey(id),
    queryFn: () => unwrap(api.products[':id'].settings.$get({ param: { id } })),
  })
  const kept = useQuery({
    queryKey: retentionKey(id),
    queryFn: () =>
      unwrap(api.products[':id'].retention.$get({ param: { id } })),
  })
  const data = settings.data
  return (
    <section className={`${card} space-y-4`}>
      <h2 className="text-base font-semibold">How long data is kept</h2>
      {settings.isError ? (
        <ErrorState
          message={settings.error.message}
          onRetry={() => settings.refetch()}
        />
      ) : null}
      {data ? (
        <>
          <Details>
            <Detail label="Events">{data.retention.event_days} days</Detail>
            <Detail label="Messages sent, skipped or failed">
              {data.retention.delivery_days} days
            </Detail>
            <Detail label="Last cleanup">
              {data.last_prune
                ? formatTime(data.last_prune.ran_at)
                : 'It has not run yet. It runs every night at 03:00 UTC.'}
            </Detail>
          </Details>
          <p className="text-muted">A message still waiting keeps its event.</p>
        </>
      ) : null}
      {kept.isError ? (
        <ErrorState
          message={kept.error.message}
          onRetry={() => kept.refetch()}
        />
      ) : null}
      {kept.data ? <KeepForForm id={id} kept={kept.data} /> : null}
    </section>
  )
}

type Kept = InferResponseType<
  (typeof api.products)[':id']['retention']['$get'],
  200
>
type Removed = InferResponseType<
  (typeof api.products)[':id']['retention']['removes']['$get'],
  200
>

/** "1200 events, 1 message and 3 records of flows", as the next clean-up counts them. */
function removedWords({ removes, counted_to: most }: Removed): string {
  const some = (count: number, one: string, many: string) =>
    count > most
      ? `more than ${plural(most, one, many)}`
      : plural(count, one, many)
  return `${some(removes.events, 'event', 'events')}, ${some(removes.messages, 'message', 'messages')} and ${some(removes.flow_rows, 'record of flows', 'records of flows')}`
}

/** Fewer days for this product. What that deletes is asked first, with the number of rows. */
function KeepForForm({ id, kept }: { id: string; kept: Kept }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const param = { id }
  const save = useMutation({
    mutationFn: async (days: { event_days: string; message_days: string }) => {
      const wanted = (text: string) => (text === '' ? null : Number(text))
      let removed = await unwrap(
        api.products[':id'].retention.removes.$get({ param, query: days }),
      )
      let again = false
      for (;;) {
        const yes = await confirm({
          title: again
            ? 'The number of rows changed'
            : 'Change how long data is kept?',
          body: `The next nightly clean-up, ${formatTime(removed.at)}, removes ${removedWords(removed)} of this product. What it removes is gone for good.${
            Object.values(removed.removes).some((n) => n > removed.counted_to)
              ? ' It takes more than one night.'
              : ''
          }`,
          confirm: 'Save',
        })
        if (!yes) return null
        try {
          return await unwrap(
            api.products[':id'].retention.$put({
              param,
              json: {
                event_days: wanted(days.event_days),
                message_days: wanted(days.message_days),
                removes: removed.removes,
              },
            }),
          )
        } catch (error) {
          // Asked again with the number of now: nobody saves one they did not see.
          if (!(error instanceof ApiError) || error.code !== 'count_changed') {
            throw error
          }
          removed = error.body as Removed
          again = true
        }
      }
    },
    onSuccess: async (saved) => {
      if (!saved) return
      toast('Saved')
      queryClient.setQueryData(retentionKey(id), saved)
      await queryClient.invalidateQueries({ queryKey: settingsKey(id) })
    },
  })
  const { own, most, least } = kept
  return (
    <form
      // Filled in again once something else is stored.
      key={`${own.event_days} ${own.message_days}`}
      noValidate
      aria-label="Keep for"
      className="space-y-3 border-t border-line pt-4"
      onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        save.mutate({
          event_days: formValue(form, 'event-days').trim(),
          message_days: formValue(form, 'message-days').trim(),
        })
      }}
    >
      <h3 className="font-medium">Keep for</h3>
      <p className="text-muted">
        This product may keep its data for fewer days, not for more, and never
        under {least}. Leave a field empty to keep it as long as this Catalyst
        does. Who changed what, and approvals, stay as long as this Catalyst
        keeps messages.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={`Events, days (${least} to ${most.event_days})`}
          name="event-days"
          type="number"
          defaultValue={own.event_days === null ? '' : String(own.event_days)}
          error={errorFor(save.error, 'event_days')}
        />
        <Field
          label={`Messages, days (${least} to ${most.message_days})`}
          name="message-days"
          type="number"
          defaultValue={
            own.message_days === null ? '' : String(own.message_days)
          }
          error={errorFor(save.error, 'message_days')}
        />
      </div>
      <Button type="submit" variant="quiet" disabled={save.isPending}>
        Save days
      </Button>
      <ErrorLine message={errorFor(save.error, null)} />
    </form>
  )
}

function SensitiveForm({ id, keys }: { id: string; keys: readonly string[] }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const save = useMutation({
    mutationFn: (wanted: string[]) =>
      unwrap(
        api.products[':id']['sensitive-keys'].$put({
          param: { id },
          json: { keys: wanted, before: [...keys] },
        }),
      ),
    onSuccess: async (data) => {
      toast('Saved')
      // Every screen shows these values, so all of them are read again.
      await queryClient.invalidateQueries()
      queryClient.setQueryData(sensitiveKeysKey(id), data)
    },
  })
  const error = errorFor(save.error, 'keys')
  return (
    <form
      // Filled in again once something else is stored.
      key={keys.join('\n')}
      noValidate
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        save.mutate(
          formValue(event.currentTarget, 'sensitive-keys')
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== ''),
        )
      }}
    >
      <div>
        <label htmlFor="sensitive-keys" className={labelLook}>
          One on each line, at most {limits.sensitiveKeys.items}
        </label>
        <textarea
          id="sensitive-keys"
          name="sensitive-keys"
          rows={4}
          spellCheck={false}
          defaultValue={keys.join('\n')}
          placeholder={'properties.card_number\ntraits.phone'}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'sensitive-keys-error' : undefined}
          className={`${inputLook} font-mono`}
        />
        <div id="sensitive-keys-error">
          <ErrorLine message={error} />
        </div>
      </div>
      <Button type="submit" variant="quiet" disabled={save.isPending}>
        Save list
      </Button>
      <ErrorLine message={errorFor(save.error, null)} />
    </form>
  )
}

/** The properties and traits that show as dots (docs/EVENTS.md, "Sensitive values"). */
function SensitiveValues({ id }: { id: string }) {
  const stored = useQuery({
    queryKey: sensitiveKeysKey(id),
    queryFn: () =>
      unwrap(api.products[':id']['sensitive-keys'].$get({ param: { id } })),
  })
  return (
    <section className={`${card} space-y-4`}>
      <div>
        <h2 className="text-base font-semibold">Sensitive values</h2>
        <p className="mt-1 text-muted">
          Catalyst shows dots for these properties and traits on every screen
          and to every agent, and keeps no copy of them in sent messages. They
          still work in conditions and are still sent. Copies of messages made
          before a value was listed keep it. A value you take off the list shows
          again.
        </p>
      </div>
      {stored.isError ? (
        <ErrorState
          message={stored.error.message}
          onRetry={() => stored.refetch()}
        />
      ) : null}
      {stored.data ? <SensitiveForm id={id} keys={stored.data.keys} /> : null}
    </section>
  )
}

type MessageEventsData = InferResponseType<
  (typeof api.products)[':id']['message-events']['$get'],
  200
>['message_events']

function MessageEventsForm({
  id,
  set,
}: {
  id: string
  set: MessageEventsData
}) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const again = () =>
    queryClient.invalidateQueries({ queryKey: messageEventsKey(id) })
  const save = useMutation({
    mutationFn: (json: { url: string; secret: string }) =>
      unwrap(
        api.products[':id']['message-events'].$put({ param: { id }, json }),
      ),
    onSuccess: async () => {
      toast('Saved')
      await again()
    },
  })
  const remove = useMutation({
    mutationFn: () =>
      unwrap(api.products[':id']['message-events'].$delete({ param: { id } })),
    onSuccess: async () => {
      toast('Removed')
      await again()
    },
  })
  const busy = save.isPending || remove.isPending
  return (
    <>
      {set ? (
        <Details>
          <Detail label="Last accepted">
            {set.last_ok_at ? formatTime(set.last_ok_at) : 'None yet'}
          </Detail>
          <Detail label="Waiting to be posted">{set.waiting}</Detail>
        </Details>
      ) : null}
      {set?.last_error ? (
        <Callout tone="bad">
          {set.last_error} What failed is tried again for two days.
        </Callout>
      ) : null}
      {/* Filled in again once something else is stored. */}
      <form
        key={set?.url ?? ''}
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          save.mutate({
            url: formValue(form, 'url'),
            secret: formValue(form, 'secret'),
          })
        }}
      >
        <Field
          label="URL"
          name="url"
          defaultValue={set?.url}
          error={errorFor(save.error, 'url')}
        />
        <Field
          label={
            set
              ? 'Signing secret (leave empty to keep the saved one)'
              : 'Signing secret (at least 16 characters)'
          }
          name="secret"
          type="password"
          autoComplete="new-password"
          error={errorFor(save.error, 'secret')}
        />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="quiet" disabled={busy}>
            {save.isPending ? 'Checking…' : set ? 'Save URL' : 'Add URL'}
          </Button>
          {set ? (
            <Button
              variant="quiet"
              disabled={busy}
              onClick={async () => {
                const yes = await confirm({
                  title: 'Stop message events?',
                  body: 'Nothing more is posted to this URL. What still waits is dropped, and your server can no longer list the last 7 days.',
                  confirm: 'Stop',
                })
                if (yes) remove.mutate()
              }}
            >
              Remove URL
            </Button>
          ) : null}
        </div>
        <ErrorLine
          message={errorFor(save.error, null) ?? remove.error?.message}
        />
      </form>
    </>
  )
}

/** A URL of the customer's own server that hears what became of each message (docs/MESSAGE_EVENTS.md). */
function MessageEvents({ id }: { id: string }) {
  const stored = useQuery({
    queryKey: messageEventsKey(id),
    queryFn: () =>
      unwrap(api.products[':id']['message-events'].$get({ param: { id } })),
  })
  return (
    <section className={`${card} space-y-4`}>
      <div>
        <h2 className="text-base font-semibold">Message events</h2>
        <p className="mt-1 text-muted">
          Catalyst posts to this URL when a message is sent, delivered, read,
          failed or skipped, when a person unsubscribes or subscribes again, and
          when an address bounces for good or marks a message as spam, signed
          with your secret. Without a URL nothing is posted. Saving sends a
          signed ping that must be answered with a 2xx. If your server missed
          some, it can list those of the last 7 days again with{' '}
          <code className="font-mono">GET /v1/message-events</code>.
        </p>
      </div>
      {stored.isError ? (
        <ErrorState
          message={stored.error.message}
          onRetry={() => stored.refetch()}
        />
      ) : null}
      {stored.data ? (
        <MessageEventsForm id={id} set={stored.data.message_events} />
      ) : null}
    </section>
  )
}

type MessageCap = InferResponseType<
  (typeof api.products)[':id']['message-caps']['$get'],
  200
>['message_caps'][number]

function MessageCapForm({
  id,
  medium,
  messages_name: name,
  cap,
}: MessageCap & { id: string }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const param = { id, medium }
  const stored = (data: { message_caps: MessageCap[] }) =>
    queryClient.setQueryData(messageCapsKey(id), data)
  const save = useMutation({
    mutationFn: (json: { messages: number; days: number }) =>
      unwrap(
        api.products[':id']['message-caps'][':medium'].$put({ param, json }),
      ),
    onSuccess: (data) => {
      toast('Saved')
      stored(data)
    },
  })
  const remove = useMutation({
    mutationFn: () =>
      unwrap(api.products[':id']['message-caps'][':medium'].$delete({ param })),
    onSuccess: (data) => {
      toast('Removed')
      stored(data)
    },
  })
  const busy = save.isPending || remove.isPending
  const { messages, days } = limits.messageCap
  /** An empty input is no number, and not 0. */
  const numberOf = (form: HTMLFormElement, field: string) =>
    Number(formValue(form, field) || Number.NaN)
  return (
    <form
      // Filled in again once something else is stored.
      key={cap ? `${cap.messages} ${cap.days}` : ''}
      noValidate
      aria-label={`Cap on ${name}`}
      className="space-y-3 border-t border-line pt-4"
      onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        save.mutate({
          messages: numberOf(form, `${medium}-messages`),
          days: numberOf(form, `${medium}-days`),
        })
      }}
    >
      <h3 className="font-medium">
        <span className="inline-block first-letter:uppercase">{name}</span>:{' '}
        {cap
          ? `at most ${cap.messages} in ${cap.days === 1 ? '1 day' : `${cap.days} days`}`
          : 'no cap'}
      </h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label={`Messages (${messages.min} to ${messages.max})`}
          name={`${medium}-messages`}
          type="number"
          defaultValue={cap ? String(cap.messages) : ''}
          error={errorFor(save.error, 'messages')}
        />
        <Field
          label={`In days (${days.min} to ${days.max})`}
          name={`${medium}-days`}
          type="number"
          defaultValue={cap ? String(cap.days) : ''}
          error={errorFor(save.error, 'days')}
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="quiet" disabled={busy}>
          {cap ? 'Save cap' : 'Set cap'}
        </Button>
        {cap ? (
          <Button
            variant="quiet"
            disabled={busy}
            onClick={() => remove.mutate()}
          >
            Remove cap
          </Button>
        ) : null}
      </div>
      <ErrorLine
        message={errorFor(save.error, null) ?? remove.error?.message}
      />
    </form>
  )
}

/** The most messages one person gets on each medium (docs/RULES.md, "Message cap"). */
function MessageCaps({ id }: { id: string }) {
  const caps = useQuery({
    queryKey: messageCapsKey(id),
    queryFn: () =>
      unwrap(api.products[':id']['message-caps'].$get({ param: { id } })),
  })
  return (
    <section className={`${card} space-y-4`}>
      <div>
        <h2 className="text-base font-semibold">Message cap</h2>
        <p className="mt-1 text-muted">
          The most messages one address or phone gets, all rules and flows
          together, also when several of your users share it. One over the cap
          is skipped, not sent later. A flow can be left out of it under "What
          starts it".
        </p>
      </div>
      {caps.isError ? (
        <ErrorState
          message={caps.error.message}
          onRetry={() => caps.refetch()}
        />
      ) : null}
      {caps.data?.message_caps.map((one) => (
        <MessageCapForm key={one.medium} id={id} {...one} />
      ))}
    </section>
  )
}

type Move = NonNullable<
  InferResponseType<(typeof api.products)[':id']['move']['$get'], 200>['move']
>

function WaitingMove({ id, move }: { id: string; move: Move }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const cancel = useMutation({
    mutationFn: () =>
      unwrap(api.products[':id'].move.$delete({ param: { id } })),
    onSuccess: () => toast('Move cancelled'),
    // Also when it was answered meanwhile: the screen then shows what is so now.
    onSettled: () => queryClient.invalidateQueries({ queryKey: moveKey(id) }),
  })
  return (
    <>
      <Callout tone="idle" role="status">
        <span className="[overflow-wrap:anywhere]">
          Waiting for {move.to} to accept it on their Products screen. This ends
          by itself on {formatTime(move.expires_at)}.
        </span>
      </Callout>
      <Button
        variant="quiet"
        disabled={cancel.isPending}
        onClick={() => cancel.mutate()}
      >
        Cancel the move
      </Button>
      <ErrorLine message={cancel.error?.message} />
    </>
  )
}

function StartMoveForm({ id, name }: { id: string; name: string }) {
  const queryClient = useQueryClient()
  const start = useMutation({
    mutationFn: (json: { email: string; name: string }) =>
      unwrap(api.products[':id'].move.$post({ param: { id }, json })),
    onSuccess: (data) => queryClient.setQueryData(moveKey(id), data),
    onError: (error) => {
      // Started in another tab: show that one.
      if (error instanceof ApiError && error.code === 'move_waiting') {
        queryClient.invalidateQueries({ queryKey: moveKey(id) })
      }
    },
  })
  return (
    <form
      noValidate
      aria-label="Move to another account"
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault()
        const form = event.currentTarget
        start.mutate({
          email: formValue(form, 'email'),
          name: formValue(form, 'name'),
        })
      }}
    >
      <Field
        label="Email of the other account"
        name="email"
        type="email"
        autoComplete="off"
        error={errorFor(start.error, 'email')}
      />
      <div>
        <label htmlFor="move-name" className={labelLook}>
          Type <span className="font-mono break-all">{name}</span> to move it
        </label>
        <input
          id="move-name"
          name="name"
          autoComplete="off"
          aria-invalid={errorFor(start.error, 'name') ? true : undefined}
          aria-describedby="move-name-error"
          className={inputLook}
        />
        <div id="move-name-error">
          <ErrorLine message={errorFor(start.error, 'name')} />
        </div>
      </div>
      <Button type="submit" variant="quiet" disabled={start.isPending}>
        Move product
      </Button>
      <ErrorLine message={errorFor(start.error, null)} />
    </form>
  )
}

/** Gives the product to another account, once that person accepts (docs/ACCOUNTS.md, "Move a product"). */
function MoveProduct({ id, name }: { id: string; name: string }) {
  const stored = useQuery({
    queryKey: moveKey(id),
    queryFn: () => unwrap(api.products[':id'].move.$get({ param: { id } })),
  })
  return (
    <section className={`${card} space-y-4`}>
      <div>
        <h2 className="text-base font-semibold">Move to another account</h2>
        <p className="mt-1 text-muted">
          Everything in this product goes with it, and nothing stops while it
          moves. The other person must have logged in to Catalyst once, and has
          7 days to accept. After that only they can open it. Write keys and
          agents that work today go on working: first revoke any they should not
          have.
        </p>
      </div>
      {stored.isError ? (
        <ErrorState
          message={stored.error.message}
          onRetry={() => stored.refetch()}
        />
      ) : null}
      {stored.data ? (
        stored.data.move ? (
          <WaitingMove id={id} move={stored.data.move} />
        ) : (
          <StartMoveForm id={id} name={name} />
        )
      ) : null}
    </section>
  )
}

function DeleteProduct({ id, name }: { id: string; name: string }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [typed, setTyped] = useState('')
  const remove = useMutation({
    mutationFn: () => unwrap(api.products[':id'].$delete({ param: { id } })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: productsKey })
      navigate('/products')
    },
  })
  return (
    <form
      className={`${card} space-y-4`}
      onSubmit={(event) => {
        event.preventDefault()
        if (typed === name) remove.mutate()
      }}
    >
      <div>
        <h2 className="text-base font-semibold">Delete this product</h2>
        <p className="mt-1 text-muted">
          Its keys stop working within a minute and messages still waiting are
          not sent. Its users, events, channels and rules are removed for good
          in the nightly cleanup. This cannot be undone.
        </p>
      </div>
      <div>
        <label htmlFor="delete-name" className={labelLook}>
          Type <span className="font-mono break-all">{name}</span> to confirm
        </label>
        <input
          id="delete-name"
          value={typed}
          autoComplete="off"
          onChange={(event) => setTyped(event.target.value)}
          className={inputLook}
        />
      </div>
      <Button
        type="submit"
        variant="quiet"
        disabled={typed !== name || remove.isPending}
      >
        Delete product
      </Button>
      <ErrorLine message={remove.error?.message} />
    </form>
  )
}

const tabs = [
  { to: '.', label: 'General' },
  { to: 'keys', label: 'Write keys' },
]

/** The title and tabs above every Settings screen. */
export function SettingsLayout() {
  return (
    <div className="space-y-6">
      <PageHeader title="Settings" />
      <nav aria-label="Settings" className="border-b border-line">
        <ul className="flex gap-4">
          {tabs.map((tab) => (
            <li key={tab.to}>
              <NavLink
                to={tab.to}
                end={tab.to === '.'}
                className={({ isActive }) =>
                  `-mb-px block border-b-2 px-1 py-2 ${isActive ? 'border-accent font-medium text-accent' : 'border-transparent text-muted hover:text-ink'}`
                }
              >
                {tab.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <Outlet />
    </div>
  )
}

/** Rename, the product's id, how long data is kept, move, and delete. */
export function SettingsPage() {
  const id = useProductId()
  const product = useQuery({
    queryKey: productKey(id),
    queryFn: () => unwrap(api.products[':id'].$get({ param: { id } })),
  })
  const name = product.data?.product.name
  return (
    <div className="max-w-3xl space-y-6">
      {name === undefined ? (
        <SkeletonRows rows={2} />
      ) : (
        <RenameForm key={id} id={id} name={name} />
      )}
      <section
        className={`${card} flex flex-wrap items-center justify-between gap-3`}
      >
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Product id</h2>
          <p className="mt-1 font-mono text-xs break-all">{id}</p>
        </div>
        <CopyButton variant="quiet" label="Copy id" text={id} />
      </section>
      <MessageCaps key={`caps-${id}`} id={id} />
      <MessageEvents key={`events-${id}`} id={id} />
      <SensitiveValues key={`sensitive-${id}`} id={id} />
      <DataKept key={`kept-${id}`} id={id} />
      {name === undefined ? null : (
        <>
          <MoveProduct key={`move-${id}`} id={id} name={name} />
          <DeleteProduct id={id} name={name} />
        </>
      )}
    </div>
  )
}
