import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useParams } from 'react-router'
import { templateOf } from '../../worker/channels/templates'
import type { Fix } from '../../worker/explain'
import { api, live, unwrap } from '../api'
import { statusKey } from '../home/model'
import { templatesQuery } from '../message-editor'
import { homePath, personPath, useFromHome } from '../paths'
import {
  kindsQuery,
  type Rule,
  rulePath,
  rulesKey,
  rulesQuery,
  useSwitchRule,
} from '../rules/model'
import { Preview } from '../rules/preview'
import {
  Button,
  ButtonLink,
  Callout,
  cardLook,
  EmptyState,
  ErrorLine,
  ErrorState,
  errorFor,
  formatTime,
  inputLook,
  labelLook,
  linkLook,
  PageHeader,
  SkeletonRows,
} from '../ui'
import { useProductId, useRuleList } from './Product'

/** Where a fix is made, for the person whose event was tried. */
function fixPath(
  productId: string,
  rule: Rule,
  userId: string,
  { link }: Fix,
): string | null {
  switch (link?.place) {
    case 'rule':
      return rulePath(productId, rule.id)
    case 'channel':
      return `/products/${productId}/channels/${rule.channel_id}/edit`
    case 'person':
      return personPath(productId, userId)
    case 'settings':
      return `/products/${productId}/settings`
    default:
      return null
  }
}

function TestRule({ productId, rule }: { productId: string; rule: Rule }) {
  const queryClient = useQueryClient()
  const fromHome = useFromHome()
  const turn = useSwitchRule(productId)
  const [chosen, setChosen] = useState<string | null>(null)
  const events = useQuery({
    queryKey: ['events', productId, rule.event_name, 'test'],
    queryFn: () =>
      unwrap(
        api.products[':id'].events.$get({
          param: { id: productId },
          query: { name: rule.event_name },
        }),
      ),
    ...live,
  })
  const kinds = useQuery(kindsQuery)
  const kind = kinds.data?.kinds.find((k) => k.kind === rule.channel?.kind)
  const templates = useQuery({
    ...templatesQuery(productId, rule.channel_id),
    enabled: kind !== undefined && 'templates' in kind && kind.templates,
  })
  const test = useMutation({
    mutationFn: (eventId: string) =>
      unwrap(
        api.products[':id'].rules[':ruleId'].test.$post({
          param: { id: productId, ruleId: rule.id },
          json: { event_id: eventId },
        }),
      ),
    onSettled: () =>
      Promise.all(
        [rulesKey(productId), statusKey(productId)].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      ),
  })
  const list = events.data?.events ?? []
  const eventId = chosen ?? list[0]?.event_id ?? ''
  const tried = test.data
  const back = fromHome ? (
    <ButtonLink to={homePath(productId)}>Back to Home</ButtonLink>
  ) : null

  if (events.isPending) return <SkeletonRows />
  if (!events.data) {
    return (
      <ErrorState
        message={events.error.message}
        onRetry={() => events.refetch()}
      />
    )
  }
  if (list.length === 0) {
    return (
      <EmptyState
        title={`No ${rule.event_name} yet`}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            {back}
            <ButtonLink to={rulePath(productId, rule.id)}>Edit rule</ButtonLink>
          </div>
        }
      >
        Test fills the message in with a real event, and none of this name has
        arrived. This screen shows it as soon as it does.
      </EmptyState>
    )
  }
  return (
    <>
      <form
        className={`${cardLook} flex flex-wrap items-end gap-3 p-4 sm:p-6`}
        onSubmit={(event) => {
          event.preventDefault()
          setChosen(eventId)
          test.mutate(eventId)
        }}
      >
        <label className="w-full min-w-0 sm:w-auto sm:flex-1">
          <span className={labelLook}>With this {rule.event_name}</span>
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
        <Button
          type="submit"
          variant={tried ? 'quiet' : 'primary'}
          disabled={test.isPending}
        >
          {test.isPending ? 'Testing…' : 'Test'}
        </Button>
      </form>
      <ErrorLine message={errorFor(test.error, 'event_id')} />
      <ErrorLine message={errorFor(test.error, null)} />
      {tried ? (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 xl:items-start">
          <section className="min-w-0 space-y-3">
            <h2 className="text-base font-semibold">Would it send?</h2>
            {tried.stops.length === 0 ? (
              <Callout tone="good" role="status">
                Yes. Nothing stops this message
                {rule.enabled ? '.' : ' once the rule is on.'}
              </Callout>
            ) : (
              <>
                <Callout tone="warn" role="status">
                  No.{' '}
                  {tried.stops.length === 1
                    ? 'One thing stops it.'
                    : `${tried.stops.length} things stop it.`}
                </Callout>
                <ul
                  aria-label="What stops it"
                  className={`${cardLook} divide-y divide-line`}
                >
                  {tried.stops.map((stop) => {
                    const path =
                      stop.fix &&
                      fixPath(productId, rule, tried.event.user_id, stop.fix)
                    return (
                      <li
                        key={`${stop.code} ${stop.sentence}`}
                        className="space-y-1 px-4 py-3 [overflow-wrap:anywhere]"
                      >
                        <p>{stop.sentence}</p>
                        {stop.fix ? (
                          <p className="text-muted">
                            {stop.fix.text}{' '}
                            {path ? (
                              <Link to={path} className={linkLook}>
                                {stop.fix.link?.label}
                              </Link>
                            ) : null}
                          </p>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              </>
            )}
            {tried.note ? <p className="text-muted">{tried.note}</p> : null}
            <div className="flex flex-wrap gap-2">
              {rule.enabled ? null : (
                <Button
                  disabled={turn.isPending}
                  onClick={() => turn.mutate(rule)}
                >
                  Turn on
                </Button>
              )}
              <ButtonLink to={rulePath(productId, rule.id)}>
                Edit rule
              </ButtonLink>
              {back}
            </div>
            <ErrorLine message={turn.error?.message} />
            {turn.data?.warning ? (
              <Callout tone="warn" role="status">
                {turn.data.warning}
              </Callout>
            ) : null}
          </section>
          {tried.fields.length > 0 ? (
            <section className={`${cardLook} min-w-0 space-y-3 p-4 sm:p-6`}>
              <h2 className="text-base font-semibold">
                The message for{' '}
                <span className="font-mono [overflow-wrap:anywhere]">
                  {tried.event.user_id}
                </span>
              </h2>
              <Preview
                data={tried}
                template={
                  templates.data
                    ? templateOf(templates.data.templates, rule.message)
                    : null
                }
                message={rule.message}
                tested
              />
            </section>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

/** `/rules/:ruleId/test`: what a rule would do with one event that arrived. It sends nothing. */
export function RuleTestPage() {
  const productId = useProductId()
  const ruleList = useRuleList()
  const { ruleId } = useParams()
  const rules = useQuery(rulesQuery(productId))
  if (!rules.data) {
    return rules.isError ? (
      <ErrorState
        message={rules.error.message}
        onRetry={() => rules.refetch()}
      />
    ) : (
      <SkeletonRows />
    )
  }
  const rule = rules.data.rules.find((item) => item.id === ruleId)
  if (!rule) {
    return (
      <EmptyState
        title="No such rule"
        action={
          <ButtonLink to={ruleList.path} variant="primary">
            Go to {ruleList.name}
          </ButtonLink>
        }
      >
        It was deleted, or this product never had it.
      </EmptyState>
    )
  }
  return (
    <section className="space-y-6">
      <PageHeader title={`Test ${rule.name}`}>
        Shows the message for an event that arrived, and what would stop it.
        Nothing is sent to anyone.
      </PageHeader>
      <TestRule key={rule.id} productId={productId} rule={rule} />
    </section>
  )
}
