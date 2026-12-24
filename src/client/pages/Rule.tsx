import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { LastChanged } from '../changes'
import { homePath, useFromHome } from '../paths'
import { RuleEditor } from '../rules/editor'
import {
  type Channel,
  channelsQuery,
  eventNamesQuery,
  type Kind,
  kindsQuery,
  type Rule,
  rulePath,
  rulesKey,
  rulesQuery,
} from '../rules/model'
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  PageHeader,
  SkeletonRows,
} from '../ui'
import { useProductId, useRuleList } from './Product'

/** `/rules/new` (`?event=` fills in the event) and, with a rule's id, `/rules/:ruleId`. */
export function RulePage() {
  const productId = useProductId()
  const ruleList = useRuleList()
  const { ruleId } = useParams()
  const [params] = useSearchParams()
  const navigate = useNavigate()
  const fromHome = useFromHome()
  const queryClient = useQueryClient()
  // A new key makes a new form, filled in from the rule as it is now.
  const [reloads, setReloads] = useState(0)
  const reload = useCallback(() => setReloads((count) => count + 1), [])
  const list = useQuery(rulesQuery(productId))
  const channelList = useQuery(channelsQuery(productId))
  const kinds = useQuery(kindsQuery)
  const eventNames = useQuery(eventNamesQuery(productId))

  // A failed refetch keeps what was read before, and the form with it.
  if (!list.data || !channelList.data || !kinds.data) {
    const failed = [list, channelList, kinds].filter((query) => query.isError)
    const [first] = failed
    return first?.error ? (
      <ErrorState
        message={first.error.message}
        onRetry={() => {
          for (const query of failed) void query.refetch()
        }}
      />
    ) : (
      <SkeletonRows />
    )
  }

  const rules: Rule[] = list.data.rules
  const channels: Channel[] = channelList.data.channels
  const kindList: Kind[] = kinds.data.kinds
  const rule = rules.find((item) => item.id === ruleId) ?? null

  if (ruleId && !rule) {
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
  if (!rule && channels.length === 0) {
    return (
      <EmptyState
        title="Connect a channel first"
        action={
          <ButtonLink
            to={`/products/${productId}/channels/new`}
            variant="primary"
          >
            Connect a channel
          </ButtonLink>
        }
      >
        A rule sends its message through a channel, and none is connected.
      </EmptyState>
    )
  }
  return (
    <section className="space-y-6">
      <PageHeader title={rule ? `Edit ${rule.name}` : 'New rule'}>
        Choose the event that starts this rule, when to send, and what the
        message says.
      </PageHeader>
      {rule ? (
        <LastChanged change={rule.last_change} updatedAt={rule.updated_at} />
      ) : null}
      <RuleEditor
        key={`${ruleId ?? 'new'} ${reloads}`}
        productId={productId}
        rule={rule}
        startEvent={params.get('event') ?? ''}
        channels={channels}
        kinds={kindList}
        seenEvents={eventNames.data?.event_names ?? []}
        onReload={reload}
        onCreated={(created) => {
          queryClient.setQueryData(
            rulesKey(productId),
            (old: typeof list.data) =>
              old && { rules: [...old.rules, created] },
          )
          // Back goes to where the new rule was started from.
          navigate(
            fromHome ? homePath(productId) : rulePath(productId, created.id),
            { replace: true },
          )
        }}
      />
    </section>
  )
}
