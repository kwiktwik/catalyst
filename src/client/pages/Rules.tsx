import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { buildRulePrompt } from '../../worker/agent-prompt'
import { templateOf, templateProblem } from '../../worker/channels/templates'
import { createRuleTask, ruleTask } from '../agent-block'
import { AskAgent, useCopyBlock } from '../agent-key'
import { api, unwrap } from '../api'
import { LastChanged, useAskOnConflict } from '../changes'
import {
  missingKindItem,
  TemplateNudge,
  templatesQuery,
} from '../message-editor'
import {
  type Channel,
  channelsQuery,
  conditionSummary,
  eventNamesQuery,
  type Kind,
  kindsQuery,
  type Rule,
  rulePath,
  rulesKey,
  rulesQuery,
  type SeenEventName,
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
  type MenuItem,
  PageHeader,
  RowMenu,
  SkeletonRows,
  StatusBadge,
  useConfirm,
  useToast,
} from '../ui'
import { useProductId } from './Product'

/**
 * The Rules screen: the list. A rule is written on its own page (`Rule.tsx`,
 * drawn by `../rules/`). This file names no channel kind.
 */

export function RulesPage() {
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
  const toggle = useSwitchRule(productId)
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
    return templateProblem(template, fields, rule.message)?.message ?? null
  }
  const askDelete = async (rule: Rule) => {
    const yes = await confirm({
      title: `Delete "${rule.name}"?`,
      body: 'Messages it has not sent yet will be skipped.',
      confirm: 'Delete',
    })
    if (yes) remove.mutate(rule)
  }
  const newButton = noChannels ? (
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
      { label: 'Test', to: `${rulePath(productId, rule.id)}/test` },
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
        This rule's messages will fail. {problem}
      </Callout>
    ) : null
  }

  return (
    <section className="space-y-6">
      <PageHeader title="Rules" actions={rules.length > 0 ? newButton : null}>
        Decide which incoming event sends a message, when it goes out, and on
        which channel.
      </PageHeader>
      {list.isPending ? <SkeletonRows /> : null}
      {list.isError ? (
        <ErrorState
          message={list.error.message}
          onRetry={() => list.refetch()}
        />
      ) : null}
      {channelList.isError ? (
        <ErrorState
          message={channelList.error.message}
          onRetry={() => channelList.refetch()}
        />
      ) : null}
      <ErrorLine message={toggle.error?.message} />
      <ErrorLine message={remove.error?.message} />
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
      {list.data && channelList.data && !rules.length ? (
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
      {rules.length > 0 && channelList.data ? (
        <NextStepBanner
          productId={productId}
          rules={rules}
          channels={channels}
          seenNames={seenNames}
          eventsLoaded={eventNames.data != null}
        />
      ) : null}
      {rules.length > 0 ? (
        <ul className={`${cardLook} divide-y divide-line`}>
          {rules.map((rule) => {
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
