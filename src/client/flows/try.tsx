import { useMutation, useQuery } from '@tanstack/react-query'
import type { InferResponseType } from 'hono/client'
import { useState } from 'react'
import { Link } from 'react-router'
import { templateOf } from '../../worker/channels/templates'
import type { DraftStep } from '../../worker/flows/definition'
import type { PathStep } from '../../worker/flows/try'
import { sendHoursWords } from '../../worker/send-hours'
import { api, live, unwrap } from '../api'
import { templatesQuery } from '../message-editor'
import { personPath } from '../paths'
import type { Kind } from '../rules/model'
import { Preview } from '../rules/preview'
import {
  Button,
  Callout,
  ErrorLine,
  errorFor,
  formatTime,
  inputLook,
  labelLook,
  linkLook,
  SkeletonRows,
  useConfirm,
} from '../ui'
import { findStep } from './tree'

/** Test: what one event that arrived would do, on the steps and here, and the same messages to one's own address. */

export type Tried = Omit<
  InferResponseType<
    (typeof api.products)[':id']['flows'][':flowId']['test']['$post'],
    200
  >,
  'path'
> & { path: PathStep[] }

type PathMessage = PathStep & { type: 'message' }

function TriedMessage({
  productId,
  tried,
  at,
  step,
  kind,
}: {
  productId: string
  tried: Tried
  at: PathMessage
  step: DraftStep & { type: 'message' }
  kind: Kind | undefined
}) {
  const templates = useQuery({
    ...templatesQuery(productId, at.channel.id),
    enabled: kind?.templates === true,
  })
  return (
    <li className="space-y-3 rounded-md border border-line p-3 [overflow-wrap:anywhere]">
      <h4 className="font-medium">{at.channel.name}</h4>
      <Preview
        data={{ event: tried.event, user: tried.user, fields: at.fields }}
        template={
          templates.data
            ? templateOf(templates.data.templates, step.message)
            : null
        }
        message={step.message}
        tested
      />
      {at.send_hours && at.held_until ? (
        <p>
          Outside its allowed hours now ({sendHoursWords(at.send_hours)}). It
          would wait until {formatTime(at.held_until)}.
        </p>
      ) : null}
      {at.cap ? (
        <p className="text-muted">
          {at.cap.sent} of {at.cap.messages} under the message cap of{' '}
          {at.cap.days === 1 ? '1 day' : `${at.cap.days} days`} so far.
        </p>
      ) : null}
      {at.note ? <p className="text-muted">{at.note}</p> : null}
      {at.stops.map((stop) => (
        <div key={`${stop.code} ${stop.sentence}`}>
          <p className="text-bad">Would be skipped. {stop.sentence}</p>
          {stop.fix ? (
            <p className="text-muted">
              {stop.fix.text}{' '}
              {stop.fix.link ? (
                <Link
                  to={
                    stop.fix.link.place === 'settings'
                      ? `/products/${productId}/settings`
                      : personPath(productId, tried.event.user_id)
                  }
                  className={linkLook}
                >
                  {stop.fix.link.label}
                </Link>
              ) : null}
            </p>
          ) : null}
        </div>
      ))}
    </li>
  )
}

function SendToMe({
  productId,
  flowId,
  tried,
  messages,
  kinds,
}: {
  productId: string
  flowId: string
  tried: Tried
  messages: PathMessage[]
  kinds: Kind[]
}) {
  const confirm = useConfirm()
  const traitOf = (at: PathMessage) =>
    kinds.find((one) => one.kind === at.channel.kind)?.recipientTrait ?? null
  const traits = [
    ...new Set(messages.map(traitOf).filter((one) => one !== null)),
  ]
  const [chosen, setChosen] = useState<string | null>(null)
  const trait = traits.find((one) => one === chosen) ?? traits[0]
  const [to, setTo] = useState('')
  const send = useMutation({
    mutationFn: (body: { trait: string; to: string }) =>
      unwrap(
        api.products[':id'].flows[':flowId'].send.$post({
          param: { id: productId, flowId },
          json: {
            ...body,
            event_id: tried.event.event_id,
            // The flow that is on the screen, or nothing.
            revision: tried.revision,
          },
        }),
      ),
  })
  if (trait === undefined) {
    return (
      <p className="text-muted">
        These messages go to a server and not to a person's address, so they
        cannot be sent to you. Send one from Channels to check it.
      </p>
    )
  }
  const mine = messages.filter((at) => traitOf(at) === trait)
  const others = messages.filter((at) => traitOf(at) !== trait)
  const count = mine.length === 1 ? '1 message' : `${mine.length} messages`
  const nameOf = (stepId: string) =>
    messages.find((at) => at.step_id === stepId)?.channel.name
  return (
    <form
      noValidate
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault()
        const address = to.trim()
        send.reset()
        if (address !== '') {
          const yes = await confirm({
            title: `Send ${count} to ${address}?`,
            body: `Real messages, filled in with the data of ${tried.event.user_id}, go to ${address} at once and without the waits. Nobody else gets them.`,
            confirm: 'Send',
          })
          if (!yes) return
        }
        send.mutate({ trait, to: address })
      }}
    >
      {traits.length > 1 ? (
        <label className="block">
          <span className={labelLook}>Which messages</span>
          <select
            value={trait}
            onChange={(event) => {
              setChosen(event.target.value)
              setTo('')
              send.reset()
            }}
            className={inputLook}
          >
            {traits.map((one) => (
              <option key={one} value={one}>
                The ones that go to the {one}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div>
        <label htmlFor="field-to" className={labelLook}>
          Your {trait}
        </label>
        <input
          id="field-to"
          value={to}
          onChange={(event) => setTo(event.target.value)}
          aria-invalid={errorFor(send.error, 'to') ? true : undefined}
          className={inputLook}
        />
        <ErrorLine message={errorFor(send.error, 'to')} />
      </div>
      {others.length > 0 ? (
        <p className="text-xs text-muted">
          Not part of this:{' '}
          {[...new Set(others.map((at) => at.channel.name))].join(', ')}.
        </p>
      ) : null}
      <Button type="submit" variant="quiet" disabled={send.isPending}>
        {send.isPending ? 'Sending…' : `Send ${count} to me`}
      </Button>
      <ErrorLine message={errorFor(send.error, null)} />
      <ErrorLine message={errorFor(send.error, 'event_id')} />
      {send.data ? (
        <ul role="status" className="space-y-1">
          {send.data.messages.map((one) => (
            <li
              key={one.step_id}
              className={`[overflow-wrap:anywhere] ${one.sent ? 'text-good' : 'text-bad'}`}
            >
              {nameOf(one.step_id)}: {one.sent ? 'sent' : 'not sent'}.{' '}
              {one.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </form>
  )
}

export function TestPanel({
  productId,
  flowId,
  eventName,
  steps,
  kinds,
  tried,
  onTest,
  onShow,
}: {
  productId: string
  flowId: string
  eventName: string
  steps: DraftStep[]
  kinds: Kind[]
  /** Of the draft as it is now. */
  tried: Tried | null
  /** Saves the draft, tests it and shows the way on the steps. */
  onTest: (eventId: string) => Promise<unknown>
  /** Goes to the steps, where this covers them. */
  onShow?: () => void
}) {
  const [chosen, setChosen] = useState<string | null>(null)
  const events = useQuery({
    queryKey: ['events', productId, eventName, 'test'],
    queryFn: () =>
      unwrap(
        api.products[':id'].events.$get({
          param: { id: productId },
          query: { name: eventName },
        }),
      ),
    enabled: eventName !== '',
    ...live,
  })
  const test = useMutation({ mutationFn: onTest })
  const list = events.data?.events ?? []
  const eventId = chosen ?? tried?.event.event_id ?? list[0]?.event_id ?? ''

  if (eventName === '') {
    return (
      <p className="text-muted">
        Choose the event that starts the flow first. Test then shows what one of
        them would do.
      </p>
    )
  }
  if (events.isPending) return <SkeletonRows />
  if (events.isError && !events.data) {
    return <ErrorLine message={events.error.message} />
  }
  if (list.length === 0) {
    return (
      <p className="text-muted">
        No {eventName} has arrived yet. Test uses a real one, and this shows it
        as soon as it does.
      </p>
    )
  }
  const messages = tried?.path.filter((at) => at.type === 'message') ?? []
  const assumed = new Set(
    tried?.path.flatMap((at) =>
      at.type === 'condition' && at.note ? [at.note] : [],
    ),
  )
  return (
    <div className="space-y-6">
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          setChosen(eventId)
          test.mutate(eventId)
        }}
      >
        <p className="text-muted">
          Shows the way one person would go, as if every wait were over. Nothing
          is sent.
        </p>
        <label className="block">
          <span className={labelLook}>With this {eventName}</span>
          <select
            value={eventId}
            onChange={(event) => {
              setChosen(event.target.value)
              test.reset()
            }}
            className={inputLook}
          >
            {list.some((event) => event.event_id === eventId) ? null : (
              <option value={eventId}>{eventId}</option>
            )}
            {list.map((event) => (
              <option key={event.event_id} value={event.event_id}>
                {event.user_id}, {formatTime(event.received_at)}
                {event.sample ? ' (sample)' : ''}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" variant="quiet" disabled={test.isPending}>
          {test.isPending ? 'Testing…' : 'Show the path'}
        </Button>
        <ErrorLine message={errorFor(test.error, 'event_id')} />
        <ErrorLine message={errorFor(test.error, null)} />
      </form>
      {tried ? (
        <>
          <Callout
            tone={tried.stops.length > 0 ? 'warn' : 'good'}
            role="status"
            action={
              onShow ? (
                <Button variant="quiet" onClick={onShow}>
                  See it on the steps
                </Button>
              ) : null
            }
          >
            {tried.stops.length > 0 ? (
              <>
                {tried.event.user_id} would not go through.{' '}
                {tried.stops.map((stop) => stop.sentence).join(' ')} The path is
                shown all the same.
              </>
            ) : (
              `${tried.event.user_id} would go this way. The steps show it.`
            )}
          </Callout>
          <section className="space-y-3">
            {[...assumed].map((note) => (
              <p key={note} className="text-muted">
                {note}
              </p>
            ))}
            <h3 className="font-semibold">Messages on this path</h3>
            {messages.length === 0 ? (
              <p className="text-muted">None.</p>
            ) : (
              <>
                <ol className="space-y-3">
                  {messages.map((at) => {
                    const step = findStep(steps, at.step_id)
                    return step?.type === 'message' ? (
                      <TriedMessage
                        key={at.step_id}
                        productId={productId}
                        tried={tried}
                        at={at}
                        step={step}
                        kind={kinds.find((one) => one.kind === at.channel.kind)}
                      />
                    ) : null
                  })}
                </ol>
                <h3 className="pt-2 font-semibold">Send to me</h3>
                <SendToMe
                  key={tried.event.event_id}
                  productId={productId}
                  flowId={flowId}
                  tried={tried}
                  messages={messages}
                  kinds={kinds}
                />
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  )
}
