import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useParams } from 'react-router'
import { approvalButton } from '../../worker/approval-words'
import { templateOf } from '../../worker/channels/templates'
import type { Field } from '../../worker/channels/types'
import { limits } from '../../worker/limits'
import { agentsPath } from '../agent-key'
import { api, live, unwrap } from '../api'
import { type ApprovalView, approvalQuery, expiresIn } from '../approvals'
import { useWho } from '../changes'
import { templatesQuery } from '../message-editor'
import { personPath } from '../paths'
import { type Condition, kindsQuery, opLabels, waitLabel } from '../rules/model'
import { Preview } from '../rules/preview'
import {
  Button,
  ButtonLink,
  Callout,
  type Column,
  cardLook,
  Detail,
  Details,
  ErrorLine,
  ErrorState,
  formatDate,
  formatTime,
  PageHeader,
  SkeletonRows,
  Table,
  type Tone,
} from '../ui'
import { useProductId, useRuleList } from './Product'

/**
 * `/approvals/:approvalId`: what an agent asks for, everything a person needs to
 * decide it, and the two buttons. An agent only has the link to this page.
 */

type RuleView = NonNullable<ApprovalView['rule']>

type Rule = RuleView['after']

const card = `${cardLook} min-w-0 space-y-3 p-4 sm:p-6`

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

function conditionText({ path, op, value }: Condition): string {
  const label = opLabels.find((one) => one.op === op)?.label ?? op
  return `${path} ${label}${value === undefined ? '' : ` ${JSON.stringify(value)}`}`
}

function valueText(value: unknown): string {
  if (Array.isArray(value)) return value.map(valueText).join('\n')
  if (value === undefined || value === null || value === '') return 'Empty'
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function useKind(name: string | undefined) {
  const kinds = useQuery(kindsQuery)
  return kinds.data?.kinds.find((kind) => kind.kind === name)
}

function labelOf(fields: readonly Field[] | undefined, key: string): string {
  return fields?.find((field) => field.key === key)?.label ?? key
}

type Difference = { label: string; before: string; after: string }

/** What an edit changes on a live rule, field by field. */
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
  ]
  // Two channels may have one name.
  return rows.filter(
    (row) =>
      row.before !== row.after ||
      (row.label === 'Channel' && before.channel_id !== after.channel_id),
  )
}

const differenceColumns: Column<Difference>[] = [
  {
    label: 'Field',
    width: 'w-24 md:w-40',
    cell: (row) => <span className="font-medium">{row.label}</span>,
  },
  {
    label: 'Live now',
    cell: (row) => (
      <span className="whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">
        {row.before}
      </span>
    ),
  },
  {
    label: 'After',
    cell: (row) => (
      <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {row.after}
      </span>
    ),
  },
]

/** Whom a rule reaches, from the events that came in so far. */
function ReachLine({ rule, reach }: { rule: Rule; reach: RuleView['reach'] }) {
  return (
    <p className="[overflow-wrap:anywhere]">
      Starts on <span className="font-mono">{rule.event_name}</span>:{' '}
      {plural(reach.arrived, 'event')} from{' '}
      {plural(reach.people, 'person', 'people')} in {limits.reachDays} days.
      {reach.tried > 0 && rule.conditions.length > 0
        ? ` ${reach.matched} of the latest ${reach.tried} would match.`
        : ''}
    </p>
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
      {details.warning ? (
        <Callout tone="warn">{details.warning}</Callout>
      ) : null}
      {action === 'update_rule' ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">What changes</h2>
          <Table
            label="What changes"
            columns={differenceColumns}
            rows={changed}
            rowKey={(row) => row.label}
          />
        </section>
      ) : null}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 xl:items-start">
        <section className={card}>
          <h2 className="text-base font-semibold">
            {deleting ? 'The rule' : 'When it sends'}
          </h2>
          <ReachLine rule={after} reach={details.reach} />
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
          </Details>
          {deleting ? (
            <p>Messages it has not sent yet are skipped.</p>
          ) : (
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

/** A message as it is stored, field by field. */
function MessageValues({
  message,
  fields,
}: {
  message: Record<string, unknown>
  fields: readonly Field[] | undefined
}) {
  return (
    <Details>
      {Object.entries(message).map(([key, value]) => (
        <Detail key={key} label={labelOf(fields, key)}>
          <span className="whitespace-pre-wrap">{valueText(value)}</span>
        </Detail>
      ))}
    </Details>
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
  const rules = details.live_rules
  return (
    <Callout tone={rules.length > 0 ? 'warn' : 'idle'}>
      {rules.length === 0
        ? 'No rule that is on sends through this channel.'
        : `${plural(rules.length, 'rule')} that ${rules.length === 1 ? 'is on stops' : 'are on stop'} sending: ${rules.join(', ')}.`}
    </Callout>
  )
}

function PersonDetails({
  productId,
  deleting,
  person,
}: {
  productId: string
  deleting: boolean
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
          {person.unsubscribed.map((row) => row.medium).join(', ') || 'Nothing'}
        </Detail>
      </Details>
      <p>
        {deleting
          ? 'Their traits, events and messages are removed for good. This cannot be undone. That they unsubscribed is kept.'
          : 'They get these messages again. Approve it only when they asked for it.'}
      </p>
      <ButtonLink to={personPath(productId, person.user_id)}>
        Open the person
      </ButtonLink>
    </section>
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
  const next: ReactNode =
    approval.target_id?.startsWith('rule_') && status !== 'pending' ? (
      <ButtonLink to={ruleList.path}>Open {ruleList.name}</ButtonLink>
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
  const { approval, rule, channel, test, person, write_key } = read.data
  const pending = approval.status === 'pending'
  return (
    <section className="space-y-6">
      <PageHeader title={`${approval.agent} asks to ${approval.ask}`}>
        {pending ? 'Nothing has happened yet. You decide.' : null}
      </PageHeader>
      {pending ? (
        <>
          {rule ? (
            <RuleDetails
              productId={productId}
              action={approval.action}
              details={rule}
            />
          ) : null}
          {channel ? <ChannelDetails details={channel} test={test} /> : null}
          {person ? (
            <PersonDetails
              productId={productId}
              deleting={approval.action === 'delete_person'}
              person={person}
            />
          ) : null}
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
              disabled={decide.isPending || Boolean(rule?.problem)}
              onClick={() => decide.mutate('approve')}
            >
              {approvalButton(approval.action)}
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
