import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useParams } from 'react-router'
import { templateOf } from '../../worker/channels/templates'
import type { Field } from '../../worker/channels/types'
import { transactionalSentence } from '../../worker/explain'
import { retryHoursWords } from '../../worker/retry-hours'
import { agentsPath } from '../agent-key'
import { api, live, unwrap } from '../api'
import {
  card,
  Differences,
  MessageValues,
  plural,
  ReachLine,
} from '../approval-parts'
import { type ApprovalView, approvalQuery, expiresIn } from '../approvals'
import { useWho } from '../changes'
import { type Difference, kindWords, labelOf, valueText } from '../differences'
import { FlowDetails } from '../flows/approval'
import { flowPath } from '../flows/model'
import { MergeSummary } from '../merge'
import { templatesQuery } from '../message-editor'
import { personPath } from '../paths'
import { type Condition, kindsQuery, opLabels, waitLabel } from '../rules/model'
import { Preview } from '../rules/preview'
import {
  Button,
  ButtonLink,
  Callout,
  Detail,
  Details,
  ErrorLine,
  ErrorState,
  formatDate,
  formatTime,
  PageHeader,
  SkeletonRows,
  type Tone,
} from '../ui'
import {
  useFlowsOn,
  useProductId,
  useRuleList,
  useTransactionalOn,
} from './Product'

/**
 * `/approvals/:approvalId`: what an agent asks for, everything a person needs to
 * decide it, and the two buttons. An agent only has the link to this page.
 */

type RuleView = NonNullable<ApprovalView['rule']>

type Rule = RuleView['after']

function conditionText({ path, op, value }: Condition): string {
  const label = opLabels.find((one) => one.op === op)?.label ?? op
  return `${path} ${label}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`
}

function useKind(name: string | undefined) {
  const kinds = useQuery(kindsQuery)
  return kinds.data?.kinds.find((kind) => kind.kind === name)
}

/** What an edit changes on a live rule, field by field. */
const retryWords = (hours: number[] | null) =>
  hours ? `Again ${retryHoursWords(hours)}` : 'Not again'

function differences(
  before: Rule,
  after: Rule,
  fields: readonly Field[] | undefined,
): Difference[] {
  const conditions = (rule: Rule) =>
    rule.conditions.map(conditionText).join('\n') || 'Every time'
  const rows: Difference[] = [
    { label: 'Name', before: before.name, after: after.name },
    { label: 'Event', before: before.event_name, after: after.event_name },
    {
      label: 'Only when',
      before: conditions(before),
      after: conditions(after),
    },
    {
      label: 'Sends',
      before: waitLabel(before.wait_seconds),
      after: waitLabel(after.wait_seconds),
    },
    {
      label: 'Unless',
      before: before.unless_event ?? 'Never',
      after: after.unless_event ?? 'Never',
    },
    {
      label: 'Channel',
      before: before.channel?.name ?? 'A removed channel',
      after: after.channel?.name ?? 'A removed channel',
    },
    ...[
      ...new Set([
        ...Object.keys(before.message),
        ...Object.keys(after.message),
      ]),
    ].map((key) => ({
      label: labelOf(fields, key),
      before: valueText(before.message[key]),
      after: valueText(after.message[key]),
    })),
    {
      label: 'If the provider says "not now"',
      before: retryWords(before.retry_hours),
      after: retryWords(after.retry_hours),
    },
    {
      label: 'Kind of message',
      before: kindWords(before.transactional),
      after: kindWords(after.transactional),
    },
  ]
  // Two channels may have one name.
  return rows.filter(
    (row) =>
      row.before !== row.after ||
      (row.label === 'Channel' && before.channel_id !== after.channel_id),
  )
}

function RuleDetails({
  productId,
  action,
  details,
}: {
  productId: string
  action: string
  details: RuleView
}) {
  const before = details.rule
  const after = details.after
  const kind = useKind(after.channel?.kind)
  const transactionalOn = useTransactionalOn()
  const templates = useQuery({
    ...templatesQuery(productId, after.channel_id),
    enabled: kind !== undefined && 'templates' in kind && kind.templates,
  })
  const deleting = action === 'delete_rule'
  const changed =
    action === 'update_rule'
      ? differences(before, after, kind?.messageFields)
      : []
  return (
    <>
      {details.problem ? (
        <Callout tone="bad" role="alert">
          This cannot be approved as it is. {details.problem}
        </Callout>
      ) : null}
      {!deleting && transactionalOn && after.transactional ? (
        <Callout tone="warn">{transactionalSentence(1)}</Callout>
      ) : null}
      {details.warning ? (
        <Callout tone="warn">{details.warning}</Callout>
      ) : null}
      {action === 'update_rule' ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">What changes</h2>
          <Differences rows={changed} />
        </section>
      ) : null}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 xl:items-start">
        <section className={card}>
          <h2 className="text-base font-semibold">
            {deleting ? 'The rule' : 'When it sends'}
          </h2>
          <ReachLine
            eventName={after.event_name}
            conditions={after.conditions.length}
            reach={details.reach}
          />
          <Details>
            <Detail label="Only when">
              {after.conditions.length === 0 ? (
                'Every time'
              ) : (
                <ul>
                  {after.conditions.map((condition) => (
                    <li key={conditionText(condition)}>
                      {conditionText(condition)}
                    </li>
                  ))}
                </ul>
              )}
            </Detail>
            <Detail label="Sends">{waitLabel(after.wait_seconds)}</Detail>
            {after.unless_event ? (
              <Detail label="Unless">
                <span className="font-mono">{after.unless_event}</span> happens
                before then
              </Detail>
            ) : null}
            <Detail label="Through">
              {after.channel
                ? `${after.channel.name}${kind ? ` (${kind.label})` : ''}`
                : 'A removed channel'}
            </Detail>
            {after.transactional ? (
              <Detail label="Kind of message">{kindWords(true)}</Detail>
            ) : null}
            {after.retry_hours ? (
              <Detail label='If the provider says "not now"'>
                {retryWords(after.retry_hours)}
              </Detail>
            ) : null}
          </Details>
          {deleting ? (
            <p>Messages it has not sent yet are skipped.</p>
          ) : action === 'resume_rule' ? null : (
            <p className="text-muted">
              Only new events send a message, past ones do not.
            </p>
          )}
        </section>
        <section className={card}>
          <h2 className="text-base font-semibold">The message</h2>
          {details.preview?.event ? null : (
            <MessageValues
              message={after.message}
              fields={kind?.messageFields}
            />
          )}
          <Preview
            data={details.preview ?? undefined}
            template={
              templates.data
                ? templateOf(templates.data.templates, after.message)
                : null
            }
            message={after.message}
          />
        </section>
      </div>
    </>
  )
}

function ChannelDetails({
  details,
  test,
}: {
  details: NonNullable<ApprovalView['channel']>
  test: ApprovalView['test']
}) {
  const kind = useKind(details.channel?.kind)
  const flowsOn = useFlowsOn()
  if (test) {
    return (
      <section className={`${card} max-w-3xl`}>
        <h2 className="text-base font-semibold">One real message</h2>
        <Details>
          {test.to === null ? null : <Detail label="To">{test.to}</Detail>}
          <Detail label="Through">
            {details.channel?.name}
            {kind ? ` (${kind.label})` : ''}
          </Detail>
        </Details>
        <MessageValues message={test.message} fields={kind?.messageFields} />
      </section>
    )
  }
  const { live_rules: rules, live_flows: flows } = details
  if (rules.length + flows.length === 0) {
    return (
      <Callout tone="idle">
        No {flowsOn ? 'rule or flow' : 'rule'} that is on sends through this
        channel.
      </Callout>
    )
  }
  return (
    <Callout tone="warn">
      {rules.length > 0 ? (
        <p>
          {plural(rules.length, 'rule')} that{' '}
          {rules.length === 1 ? 'is on stops' : 'are on stop'} sending:{' '}
          {rules.join(', ')}.
        </p>
      ) : null}
      {flows.length > 0 ? (
        <p>
          {plural(flows.length, 'flow')} {flows.length === 1 ? 'stops' : 'stop'}{' '}
          sending through it, also to the people inside: {flows.join(', ')}.
        </p>
      ) : null}
    </Callout>
  )
}

function PersonDetails({
  productId,
  action,
  person,
}: {
  productId: string
  action: ApprovalView['approval']['action']
  person: NonNullable<ApprovalView['person']>
}) {
  return (
    <section className={`${card} max-w-3xl`}>
      <Details>
        <Detail label="Person">
          <span className="font-mono">{person.user_id}</span>
        </Detail>
        <Detail label="Stored">
          {plural(person.events, 'event')}, {plural(person.messages, 'message')}
        </Detail>
        <Detail label="Unsubscribed from">
          {person.unsubscribed
            .map((row) =>
              row.reach === 'marketing'
                ? `${row.medium} (marketing)`
                : row.medium,
            )
            .join(', ') || 'Nothing'}
        </Detail>
        {person.bounced.map((row) => (
          <Detail key={row.medium} label={`Bounced on ${row.medium}`}>
            <p className="font-mono [overflow-wrap:anywhere]">{row.address}</p>
            <p className="text-muted [overflow-wrap:anywhere]">
              {formatTime(row.bounced_at)}. {row.reason}
            </p>
          </Detail>
        ))}
      </Details>
      <p>
        {action === 'allow_address'
          ? 'Messages go to this address again, for everybody who has it. Approve it only when it works now: more bounces harm how all your messages are delivered. The provider may keep its own list of such addresses, so take it off there too.'
          : action === 'delete_person'
            ? 'Their traits, events and messages are removed for good, also those of a user id that was merged into them. This cannot be undone. That they unsubscribed is kept.'
            : person.bounced.length > 0
              ? 'They are subscribed again. Nothing goes to an address that bounced until that is allowed too, on their page. Approve it only when they asked for it.'
              : 'They get these messages again. Approve it only when they asked for it.'}
      </p>
      <ButtonLink to={personPath(productId, person.user_id)}>
        Open the person
      </ButtonLink>
    </section>
  )
}

function MergeDetails({
  productId,
  merge,
}: {
  productId: string
  merge: NonNullable<ApprovalView['merge']>
}) {
  if (merge.value === null) {
    return (
      <Callout tone="bad" role="alert">
        This cannot be approved as it is. {merge.problem}
      </Callout>
    )
  }
  return (
    <section className={`${card} max-w-3xl`}>
      <MergeSummary preview={merge.value} />
      <p>Approve it only when you know that both are the same human.</p>
      <div className="flex flex-wrap gap-2">
        <ButtonLink to={personPath(productId, merge.value.from_user_id)}>
          Open the one that ends
        </ButtonLink>
        <ButtonLink to={personPath(productId, merge.value.into_user_id)}>
          Open the one that stays
        </ButtonLink>
      </div>
    </section>
  )
}

/** What a resume sends at once. */
function HeldNote({ held }: { held: NonNullable<ApprovalView['held']> }) {
  const { messages, late } = held
  return (
    <Callout tone="warn">
      {messages === 0
        ? 'It holds no message that would go out now.'
        : `${plural(messages, 'message')} it held ${messages === 1 ? 'goes' : 'go'} out at once.`}
      {late > 0
        ? ` ${late} ${late === 1 ? 'is' : 'are'} more than 24 hours late and will be skipped.`
        : ''}
    </Callout>
  )
}

function WriteKeyDetails({
  writeKey,
}: {
  writeKey: NonNullable<ApprovalView['write_key']>
}) {
  return (
    <section className={`${card} max-w-3xl`}>
      <Details>
        <Detail label="Key">
          {writeKey.name}{' '}
          <span className="font-mono text-muted">ck_…{writeKey.last4}</span>
        </Detail>
        {writeKey.created_at ? (
          <Detail label="Created">{formatDate(writeKey.created_at)}</Detail>
        ) : null}
      </Details>
      <p>
        Servers that use it stop working within a minute. This cannot be undone.
      </p>
    </section>
  )
}

const tones: Record<ApprovalView['approval']['status'], Tone> = {
  pending: 'idle',
  running: 'idle',
  done: 'good',
  failed: 'bad',
  rejected: 'idle',
  expired: 'idle',
  changed: 'warn',
}

/** How it ended, and that the agent finds out by itself. */
function Outcome({
  productId,
  approval,
}: {
  productId: string
  approval: ApprovalView['approval']
}) {
  const who = useWho()
  const ruleList = useRuleList()
  const { status, decided_by, decided_at } = approval
  const { target_id } = approval
  const next: ReactNode = target_id?.startsWith('rule_') ? (
    <ButtonLink to={ruleList.path}>Open {ruleList.name}</ButtonLink>
  ) : target_id?.startsWith('flow_') && approval.action === 'publish_flow' ? (
    <ButtonLink to={flowPath(productId, target_id)}>Open the flow</ButtonLink>
  ) : null
  return (
    <>
      <Callout
        tone={tones[status]}
        role={status === 'failed' ? 'alert' : 'status'}
      >
        <p className="[overflow-wrap:anywhere]">{approval.sentence}</p>
        {decided_at ? (
          <p className="text-xs">
            {status === 'rejected' ? 'Rejected' : 'Approved'} by{' '}
            {who(decided_by ? { type: 'person', name: decided_by } : null)},{' '}
            {formatTime(decided_at)}
          </p>
        ) : null}
      </Callout>
      {status === 'running' ? null : (
        <p className="text-muted">
          You can go back to your agent. It reads this answer itself.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {next}
        <ButtonLink to={agentsPath(productId)}>Open Agents</ButtonLink>
      </div>
    </>
  )
}

export function ApprovalPage() {
  const productId = useProductId()
  const { approvalId = '' } = useParams()
  const queryClient = useQueryClient()
  const query = approvalQuery(productId, approvalId)
  const read = useQuery({ ...query, ...live })
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') => {
      const param = { id: productId, approvalId }
      const one = api.products[':id'].approvals[':approvalId']
      return decision === 'approve'
        ? unwrap(one.approve.$post({ param }))
        : unwrap(one.reject.$post({ param }))
    },
    // It may have changed a rule, a channel, a key or a person.
    onSettled: () => queryClient.invalidateQueries(),
  })
  if (!read.data) {
    return read.isError ? (
      <ErrorState message={read.error.message} onRetry={() => read.refetch()} />
    ) : (
      <SkeletonRows />
    )
  }
  const { approval, rule, flow, channel, test, person, held, write_key } =
    read.data
  const { merge } = read.data
  const problem = rule?.problem ?? flow?.problem ?? merge?.problem
  const pending = approval.status === 'pending'
  return (
    <section className="space-y-6">
      <PageHeader title={`${approval.agent} asks to ${approval.ask}`}>
        {pending ? 'Nothing has happened yet. You decide.' : null}
      </PageHeader>
      {pending ? (
        <>
          {held ? <HeldNote held={held} /> : null}
          {rule ? (
            <RuleDetails
              productId={productId}
              action={approval.action}
              details={rule}
            />
          ) : null}
          {flow ? (
            <FlowDetails
              productId={productId}
              action={approval.action}
              details={flow}
            />
          ) : null}
          {channel ? <ChannelDetails details={channel} test={test} /> : null}
          {person ? (
            <PersonDetails
              productId={productId}
              action={approval.action}
              person={person}
            />
          ) : null}
          {merge ? <MergeDetails productId={productId} merge={merge} /> : null}
          {write_key ? <WriteKeyDetails writeKey={write_key} /> : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="quiet"
              disabled={decide.isPending}
              onClick={() => decide.mutate('reject')}
            >
              Reject
            </Button>
            <Button
              disabled={decide.isPending || Boolean(problem)}
              onClick={() => decide.mutate('approve')}
            >
              {approval.button}
            </Button>
            <span className="text-muted">{expiresIn(approval.expires_at)}</span>
          </div>
          <ErrorLine message={decide.error?.message} />
        </>
      ) : (
        <Outcome productId={productId} approval={approval} />
      )}
    </section>
  )
}
