import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from 'react-router'
import { buildRulePrompt } from '../../worker/agent-prompt'
import { templateOf, templateProblem } from '../../worker/channels/templates'
import type { SourceCounts } from '../../worker/services/counts'
import { createRuleTask, ruleTask } from '../agent-block'
import { AskAgent, useCopyBlock } from '../agent-key'
import { api, live, unwrap } from '../api'
import { LastChanged, useAskOnConflict } from '../changes'
import {
  flowPath,
  flowPeoplePath,
  flowsQuery,
  type ListedFlow,
  people,
  stateOf,
} from '../flows/model'
import {
  missingKindItem,
  TemplateNudge,
  templatesQuery,
} from '../message-editor'
import { Moved } from '../moved'
import { messagePath } from '../paths'
import { useConvertRule } from '../rules/convert'
import {
  type Channel,
  channelsQuery,
  conditionSummary,
  countsQuery,
  eventNamesQuery,
  type Kind,
  kindsQuery,
  plural,
  type Rule,
  rulePath,
  rulesKey,
  rulesQuery,
  type SeenEventName,
  usePauseRule,
  useSwitchRule,
  waitLabel,
} from '../rules/model'
import { NextStepBanner, StepPill } from '../rules/next-step'
import {
  Button,
  ButtonLink,
  Callout,
  cardLook,
  EmptyState,
  ErrorLine,
  ErrorState,
  linkLook,
  type MenuItem,
  PageHeader,
  RowMenu,
  SkeletonRows,
  StatusBadge,
  useConfirm,
  useToast,
} from '../ui'
import { useFlowsOn, useProductId } from './Product'

/**
 * The list of what sends messages: `/flows` has the flows and the rules, a rule
 * being the flow with a single message. With flows switched off it is `/rules`,
 * the rules alone. A rule is written on its own page (`Rule.tsx`), a flow in
 * its builder (`Flow.tsx`). This file names no channel kind.
 */

export function FlowsPage() {
  return <SourcesPage withFlows />
}

/** `/rules`, which moved into Flows. */
export function RulesPage() {
  const flowsOn = useFlowsOn()
  if (flowsOn === undefined) return <SkeletonRows />
  return flowsOn ? <Moved to="../flows" /> : <SourcesPage withFlows={false} />
}

/** Who is inside now, and what went out. */
function Counts({
  productId,
  id,
  counts,
  ofFlow = false,
}: {
  productId: string
  id: string
  /** A flow says who is inside, step by step. */
  ofFlow?: boolean
  counts: Record<string, SourceCounts> | undefined
}) {
  if (!counts) return null
  const { people_inside, sent_7_days } = counts[id] ?? {
    people_inside: 0,
    sent_7_days: 0,
  }
  return (
    <p className="mt-1 text-muted">
      {ofFlow && people_inside > 0 ? (
        <Link to={flowPeoplePath(productId, id)} className={linkLook}>
          {people(people_inside)} inside
        </Link>
      ) : (
        `${people(people_inside)} inside`
      )}{' '}
      ·{' '}
      {sent_7_days > 0 ? (
        <Link
          to={`${messagePath(productId)}?rule_id=${encodeURIComponent(id)}`}
          className={linkLook}
        >
          {sent_7_days.toLocaleString()} sent in 7 days
        </Link>
      ) : (
        '0 sent in 7 days'
      )}
    </p>
  )
}

/** One flow of the list. What it says is what people go through now, not the draft. */
function FlowRow({
  productId,
  flow,
  channels,
  waiting,
  counts,
}: {
  productId: string
  flow: ListedFlow
  /** `undefined` until they are read. */
  channels: Channel[] | undefined
  /** Its event has not arrived yet. */
  waiting: boolean
  counts: Record<string, SourceCounts> | undefined
}) {
  const { tone, label } = stateOf(flow)
  const runs = flow.status === 'on' || flow.status === 'finishing'
  const gone =
    channels !== undefined &&
    flow.channel_ids.some((id) => !channels.some((one) => one.id === id))
  const broken = channels?.find(
    (one) => one.status === 'error' && flow.channel_ids.includes(one.id),
  )
  return (
    <li className="space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 font-semibold [overflow-wrap:anywhere]">
              {flow.name}
            </h2>
            <StatusBadge tone={tone}>{label}</StatusBadge>
            {flow.paused_at === null ? null : (
              <StatusBadge tone="warn">Paused</StatusBadge>
            )}
            {flow.status === 'on' && waiting ? (
              <StatusBadge tone="warn">
                Waiting for {flow.trigger_event}
              </StatusBadge>
            ) : null}
          </div>
          <p className="mt-1 [overflow-wrap:anywhere]">
            {flow.trigger_event ? (
              <>
                When <span className="font-mono">{flow.trigger_event}</span>,{' '}
                {conditionSummary(flow.conditions)},{' '}
                {flow.messages === 0
                  ? 'no message yet'
                  : `send ${plural(flow.messages, 'message')}`}
              </>
            ) : (
              'No event starts it yet'
            )}
          </p>
          <Counts productId={productId} id={flow.id} counts={counts} ofFlow />
          <div className="mt-1">
            <LastChanged
              change={flow.last_change}
              updatedAt={flow.updated_at}
            />
          </div>
        </div>
        <ButtonLink to={flowPath(productId, flow.id)}>Edit</ButtonLink>
      </div>
      {runs && gone ? (
        <Callout
          tone="bad"
          role="alert"
          action={
            <ButtonLink to={flowPath(productId, flow.id)}>
              Choose channel
            </ButtonLink>
          }
        >
          A channel of this flow was removed, so its messages there are skipped.
        </Callout>
      ) : null}
      {runs && broken ? (
        <Callout
          tone="bad"
          role="alert"
          action={
            <ButtonLink to={`/products/${productId}/channels`}>
              Fix channel
            </ButtonLink>
          }
        >
          Channel "{broken.name}" has an error
          {broken.status_reason ? `: ${broken.status_reason}` : '.'}
        </Callout>
      ) : null}
    </li>
  )
}

function SourcesPage({ withFlows }: { withFlows: boolean }) {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const askOnConflict = useAskOnConflict()
  const toast = useToast()
  const copyBlock = useCopyBlock(productId)
  const list = useQuery(rulesQuery(productId))
  const channelList = useQuery(channelsQuery(productId))
  const kinds = useQuery(kindsQuery)
  const eventNames = useQuery(eventNamesQuery(productId))
  const flowList = useQuery({
    ...flowsQuery(productId),
    enabled: withFlows,
    ...live,
  })
  const counted = useQuery(countsQuery(productId))
  const toggle = useSwitchRule(productId)
  const pause = usePauseRule(productId)
  const convert = useConvertRule(productId)
  const remove = useMutation({
    mutationFn: (rule: Rule) =>
      askOnConflict(rule, 'Delete', (revision) =>
        unwrap(
          api.products[':id'].rules[':ruleId'].$delete({
            param: { id: productId, ruleId: rule.id },
            query: { revision: String(revision) },
          }),
        ),
      ),
    onSuccess: (done) => {
      if (done) toast('Rule deleted')
    },
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: rulesKey(productId) }),
  })

  const rules: Rule[] = list.data?.rules ?? []
  const flows: ListedFlow[] = (withFlows && flowList.data?.flows) || []
  // One list, oldest first. ISO times sort as text.
  const sources = [
    ...rules.map((rule) => ({ rule, flow: null, at: rule.created_at })),
    ...flows.map((flow) => ({ rule: null, flow, at: flow.created_at })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
  const channels: Channel[] = channelList.data?.channels ?? []
  const kindList: Kind[] = kinds.data?.kinds ?? []
  const seenEvents: SeenEventName[] = eventNames.data?.event_names ?? []
  const seenNames = new Set(
    seenEvents.filter((item) => !item.sample).map((item) => item.name),
  )
  const noChannels = channelList.data != null && channels.length === 0
  // The templates behind the rules that are on, to say which would fail now.
  const checked = channels.filter(
    (channel) =>
      kindList.find((kind) => kind.kind === channel.kind)?.templates &&
      rules.some((rule) => rule.enabled && rule.channel_id === channel.id),
  )
  const templateLists = useQueries({
    queries: checked.map((channel) => templatesQuery(productId, channel.id)),
  })
  const problemOf = (rule: Rule): string | null => {
    if (!rule.enabled) return null
    const at = checked.findIndex((channel) => channel.id === rule.channel_id)
    const list = templateLists[at]?.data
    const fields = kindList.find(
      (kind) => kind.kind === rule.channel?.kind,
    )?.messageFields
    if (!list || list.problem || !fields) return null
    const template = templateOf(list.templates, rule.message)
    if (!template && list.truncated) return null
    const broken = templateProblem(template, fields, rule.message)
    if (broken) return `This rule's messages will fail. ${broken.message}`
    // The provider moved the template to marketing: it still goes out.
    const { transactional } = rule
    return (
      templateProblem(template, fields, rule.message, transactional)?.message ??
      null
    )
  }
  const askDelete = async (rule: Rule) => {
    const yes = await confirm({
      title: `Delete "${rule.name}"?`,
      body: 'Messages it has not sent yet will be skipped.',
      confirm: 'Delete',
    })
    if (yes) remove.mutate(rule)
  }
  const newButton = withFlows ? (
    <ButtonLink to={flowPath(productId, 'new')} variant="primary">
      New flow
    </ButtonLink>
  ) : noChannels ? (
    <Button disabled>New rule</Button>
  ) : (
    <ButtonLink to={rulePath(productId, 'new')} variant="primary">
      New rule
    </ButtonLink>
  )
  const channelsPath = `/products/${productId}/channels`

  /** Every action on a rule but Edit. */
  const menuOf = (rule: Rule): MenuItem[] => {
    const kind = rule.channel
      ? kindList.find((item) => item.kind === rule.channel?.kind)
      : null
    return [
      kind === undefined
        ? missingKindItem(kinds.isPending)
        : {
            label: 'Copy for agent',
            onSelect: () =>
              copyBlock(
                ruleTask(
                  rule,
                  buildRulePrompt({
                    origin: window.location.origin,
                    productId,
                    rule,
                    kind,
                  }),
                ),
              ),
          },
      {
        label: rule.enabled ? 'Turn off' : 'Turn on',
        disabled: toggle.isPending,
        onSelect: () => toggle.mutate(rule),
      },
      ...(rule.enabled
        ? [
            {
              label: rule.paused_at === null ? 'Pause' : 'Resume',
              disabled: pause.isPending,
              onSelect: () => pause.mutate(rule),
            },
          ]
        : []),
      { label: 'Test', to: `${rulePath(productId, rule.id)}/test` },
      ...(withFlows
        ? [
            {
              label: 'Convert to flow',
              note: 'Makes a draft. The rule goes on until you turn the flow on',
              disabled: convert.isPending,
              onSelect: () => convert.mutate(rule.id),
            },
          ]
        : []),
      {
        label: 'Delete',
        disabled: remove.isPending,
        onSelect: () => askDelete(rule),
      },
    ]
  }

  /** What stops a rule's messages, with the way to fix it. */
  const problemStrip = (rule: Rule) => {
    const channel = channels.find((item) => item.id === rule.channel_id)
    if (!rule.channel) {
      return (
        <Callout
          tone="bad"
          role="alert"
          action={
            noChannels ? (
              <ButtonLink to={channelsPath}>Open Channels</ButtonLink>
            ) : (
              <ButtonLink to={rulePath(productId, rule.id)}>
                Choose channel
              </ButtonLink>
            )
          }
        >
          This rule's channel was removed.{' '}
          {noChannels
            ? 'Connect a channel, then choose it here so it can send again.'
            : 'Choose another channel so it can send again.'}
        </Callout>
      )
    }
    if (channel?.status === 'error') {
      return (
        <Callout
          tone="bad"
          role="alert"
          action={<ButtonLink to={channelsPath}>Fix channel</ButtonLink>}
        >
          Channel "{channel.name}" has an error
          {channel.status_reason ? `: ${channel.status_reason}` : '.'}
        </Callout>
      )
    }
    const problem = problemOf(rule)
    return problem ? (
      <Callout tone="bad" role="alert">
        {problem}
      </Callout>
    ) : null
  }

  return (
    <section className="space-y-6">
      <PageHeader
        title={withFlows ? 'Flows' : 'Rules'}
        actions={sources.length > 0 ? newButton : null}
      >
        {withFlows
          ? 'What sends your messages. A flow takes a person through several steps after an event; a rule sends a single message.'
          : 'Decide which incoming event sends a message, when it goes out, and on which channel.'}
      </PageHeader>
      {list.isPending || (withFlows && flowList.isPending) ? (
        <SkeletonRows />
      ) : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {withFlows && flowList.isError ? (
        <ErrorState
          message={flowList.error.message}
          onRetry={() => flowList.refetch()}
        />
      ) : null}
      {channelList.isError ? (
        <ErrorState
          message={channelList.error.message}
          onRetry={() => channelList.refetch()}
        />
      ) : null}
      <ErrorLine
        message={
          counted.isError
            ? `The numbers could not be read. ${counted.error.message}`
            : undefined
        }
      />
      <ErrorLine message={toggle.error?.message} />
      <ErrorLine message={pause.error?.message} />
      <ErrorLine message={remove.error?.message} />
      <ErrorLine message={convert.error?.message} />
      {toggle.data?.warning ? (
        <Callout tone="warn" role="status">
          {toggle.data.warning}
        </Callout>
      ) : null}
      {checked.map((channel, index) => {
        const list = templateLists[index]
        const problem = list?.data?.problem
        // A field never filled in is said in the editor; here it would nag.
        if (!list || !problem || problem.setup) return null
        return (
          <TemplateNudge
            key={channel.id}
            problem={problem}
            productId={productId}
            channelId={channel.id}
            channelName={channel.name}
            sameTab
            loading={list.isFetching}
            onRetry={() => list.refetch()}
          />
        )
      })}
      {withFlows && list.data && flowList.data && sources.length === 0 ? (
        <EmptyState title="No flows yet" action={newButton}>
          A flow sends more than one message, or waits and checks before it
          does: a reminder an hour after a cart was left, that stops when the
          order is paid.
        </EmptyState>
      ) : null}
      {!withFlows && list.data && channelList.data && !rules.length ? (
        <EmptyState
          title="No rules yet"
          action={
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
                <StepPill
                  number={1}
                  label="Connect a channel"
                  state={noChannels ? 'current' : 'done'}
                />
                <StepPill
                  number={2}
                  label="Create a rule"
                  state={noChannels ? 'next' : 'current'}
                />
                <StepPill number={3} label="Send events" state="next" />
              </div>
              {noChannels ? (
                <ButtonLink to={channelsPath} variant="primary">
                  Connect a channel
                </ButtonLink>
              ) : (
                newButton
              )}
            </div>
          }
        >
          A rule sends a message on one of your channels when an event you
          choose arrives and its conditions hold.
        </EmptyState>
      ) : null}
      {rules.length > 0 &&
      channelList.data &&
      // It speaks of the rules only: not while a flow sends.
      !flows.some((flow) => flow.status === 'on') ? (
        <NextStepBanner
          productId={productId}
          rules={rules}
          channels={channels}
          seenNames={seenNames}
          eventsLoaded={eventNames.data != null}
        />
      ) : null}
      {sources.length > 0 ? (
        <ul
          aria-label={withFlows ? 'Flows and rules' : 'Rules'}
          className={`${cardLook} divide-y divide-line`}
        >
          {sources.map(({ rule, flow }) => {
            if (!rule) {
              return (
                <FlowRow
                  key={flow.id}
                  productId={productId}
                  flow={flow}
                  channels={channelList.data?.channels}
                  waiting={
                    eventNames.data != null &&
                    !seenNames.has(flow.trigger_event)
                  }
                  counts={counted.data?.counts}
                />
              )
            }
            const trait = kindList.find(
              (item) => item.kind === rule.channel?.kind,
            )?.recipientTrait
            const waiting =
              eventNames.data != null && !seenNames.has(rule.event_name)
            return (
              <li key={rule.id} className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 basis-60">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="min-w-0 font-semibold">{rule.name}</h2>
                      <StatusBadge tone={rule.enabled ? 'good' : 'idle'}>
                        {rule.enabled ? 'On' : 'Off'}
                      </StatusBadge>
                      {rule.paused_at === null ? null : (
                        <StatusBadge tone="warn">Paused</StatusBadge>
                      )}
                      {withFlows ? (
                        <span className="text-xs text-muted">Rule</span>
                      ) : null}
                      {waiting ? (
                        <StatusBadge tone="warn">
                          Waiting for {rule.event_name}
                        </StatusBadge>
                      ) : null}
                    </div>
                    <p className="mt-1 [overflow-wrap:anywhere]">
                      When <span className="font-mono">{rule.event_name}</span>,{' '}
                      {conditionSummary(rule.conditions.length)}, send through{' '}
                      {rule.channel ? (
                        rule.channel.name
                      ) : (
                        <span className="text-bad">a removed channel</span>
                      )}{' '}
                      {waitLabel(rule.wait_seconds)}
                      {rule.unless_event ? (
                        <>
                          , unless{' '}
                          <span className="font-mono">{rule.unless_event}</span>{' '}
                          happens before then
                        </>
                      ) : null}
                    </p>
                    {trait ? (
                      <p className="mt-1 text-xs text-muted">
                        Needs the trait{' '}
                        <span className="font-mono">{trait}</span>
                      </p>
                    ) : null}
                    <Counts
                      productId={productId}
                      id={rule.id}
                      counts={counted.data?.counts}
                    />
                    <div className="mt-1">
                      <LastChanged
                        change={rule.last_change}
                        updatedAt={rule.updated_at}
                      />
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <ButtonLink to={rulePath(productId, rule.id)}>
                      Edit
                    </ButtonLink>
                    <RowMenu of={rule.name} items={menuOf(rule)} />
                  </div>
                </div>
                {problemStrip(rule)}
              </li>
            )
          })}
        </ul>
      ) : null}
      {list.data ? (
        <AskAgent productId={productId} task={createRuleTask()} heading="h2" />
      ) : null}
    </section>
  )
}
