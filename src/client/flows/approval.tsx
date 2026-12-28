import { useQueries, useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { templateOf } from '../../worker/channels/templates'
import { transactionalSentence } from '../../worker/explain'
import type { DraftStep, FlowDraft } from '../../worker/flows/definition'
import { conditionText } from '../../worker/flows/words'
import { sendHoursWords } from '../../worker/send-hours'
import {
  card,
  Differences,
  MessageValues,
  plural,
  ReachLine,
} from '../approval-parts'
import type { ApprovalView } from '../approvals'
import { templatesQuery } from '../message-editor'
import { useTransactionalOn } from '../pages/Product'
import { type Channel, type Kind, kindsQuery } from '../rules/model'
import { Preview } from '../rules/preview'
import { Callout, Detail, Details } from '../ui'
import { flowDifferences } from './diff'
import { StepIcon } from './icons'
import { people } from './model'
import {
  capWords,
  entryLabels,
  goalWords,
  holdoutWords,
  keyWords,
  reentryWords,
  stepWords,
} from './step-words'
import { allSteps } from './tree'

/** On the approval page: what a person has to see before a flow is published or deleted. */

type FlowView = NonNullable<ApprovalView['flow']>

/** The steps to read, numbered as the messages beside them. */
function StepOutline({
  steps,
  all,
  numbers,
  ...names
}: {
  steps: DraftStep[]
  /** The steps of the whole flow. */
  all: DraftStep[]
  numbers: ReadonlyMap<string, number>
  channels: Channel[]
  kinds: Kind[]
}) {
  return (
    <ol className="space-y-2">
      {steps.map((step) => (
        <li key={step.id} className="space-y-2">
          <p className="flex items-start gap-2">
            <StepIcon icon={step.type} />
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {numbers.get(step.id)}.{' '}
              {stepWords(step, names.channels, names.kinds, all).title}
            </span>
          </p>
          {step.type === 'condition'
            ? (['yes', 'no'] as const).map((side) => (
                <div
                  key={side}
                  className="ml-2 border-l-2 border-line-strong pl-3"
                >
                  <p className="pb-1 text-xs font-medium text-muted">
                    {side === 'yes' ? 'Yes' : 'No'}
                    {step[side].length === 0 ? ': goes on below' : null}
                  </p>
                  <StepOutline
                    {...names}
                    steps={step[side]}
                    all={all}
                    numbers={numbers}
                  />
                </div>
              ))
            : null}
        </li>
      ))}
    </ol>
  )
}

/** What happens to the people inside, and to the rule the flow was made from. */
function Inside({
  deleting,
  details,
}: {
  deleting: boolean
  details: FlowView
}) {
  const { flow } = details
  const { people_inside: inside, replaces } = flow
  const said: ReactNode[] = []
  if (inside > 0) {
    const who = `${people(inside)} ${inside === 1 ? 'is' : 'are'} inside now.`
    said.push(
      deleting
        ? `${who} They stop and get nothing more from it.`
        : details.people === 'stop'
          ? `${who} They stop and get nothing more from the version they are on.`
          : `${who} They finish on the version they started.`,
    )
  }
  if (replaces && !replaces.retired) {
    said.push(
      deleting
        ? `The rule "${replaces.name}" stays as it is.`
        : `It takes over from the rule "${replaces.name}", which starts nothing any more.`,
    )
  } else if (replaces && replaces.messages_waiting > 0) {
    said.push(
      `The rule "${replaces.name}", which it took over from, still has ${plural(replaces.messages_waiting, 'message')} waiting. ${deleting || details.people === 'stop' ? 'They are skipped.' : 'They go out.'}`,
    )
  }
  if (deleting) said.push('A deleted flow does not come back.')
  else said.push('Only new events start it, past ones do not.')
  return (
    <>
      {said.map((line) => (
        <p key={String(line)} className="[overflow-wrap:anywhere]">
          {line}
        </p>
      ))}
    </>
  )
}

export function FlowDetails({
  productId,
  action,
  details,
}: {
  productId: string
  action: string
  details: FlowView
}) {
  const deleting = action === 'delete_flow'
  const resuming = action === 'resume_flow'
  // Stored without gaps, or a draft: one shape to read.
  const next = details.next as unknown as FlowDraft
  const live = details.live && {
    number: details.live.number,
    definition: details.live.definition as unknown as FlowDraft,
  }
  const kinds: Kind[] = useQuery(kindsQuery).data?.kinds ?? []
  const channels = details.channels as Channel[]
  const kindOf = (channelId: string | null) => {
    const channel = channels.find((one) => one.id === channelId)
    return kinds.find((one) => one.kind === channel?.kind)
  }
  const steps = allSteps(next.steps)
  const numbers = new Map(steps.map((step, index) => [step.id, index + 1]))
  const messages = steps.filter((step) => step.type === 'message')
  const withTemplates = channels.filter(
    ({ id }) =>
      kindOf(id)?.templates && messages.some((step) => step.channel_id === id),
  )
  const lists = useQueries({
    queries: withTemplates.map(({ id }) => templatesQuery(productId, id)),
  })
  const changes =
    live && !deleting && !resuming
      ? flowDifferences(live.definition, next, channels, kinds)
      : null
  const marked = messages.filter((step) => step.transactional).length
  const transactionalOn = useTransactionalOn()
  const { most_messages: most, messages_name: name } = details
  const sends = `Sends up to ${most} ${most === 1 ? name.replace(/s$/, '') : name} per person`
  return (
    <>
      {details.problem ? (
        <Callout tone="bad" role="alert">
          This cannot be approved as it is. {details.problem}
        </Callout>
      ) : null}
      {!deleting && transactionalOn && marked > 0 ? (
        <Callout tone="warn">{transactionalSentence(marked)}</Callout>
      ) : null}
      {details.warnings.map((warning) => (
        <Callout key={`${warning.step_id} ${warning.message}`} tone="warn">
          {warning.step_id === null
            ? null
            : `Step ${numbers.get(warning.step_id)}: `}
          {warning.message}
        </Callout>
      ))}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 xl:items-start">
        <section className={card}>
          <h2 className="text-base font-semibold">
            {deleting ? 'The flow' : 'What it does'}
          </h2>
          <ReachLine
            eventName={next.trigger.event}
            conditions={next.trigger.conditions.length}
            reach={details.reach}
          />
          {most > 0 ? (
            <p>
              {sends}
              {next.entry === 'every_time' ? ' for each event' : ''}.
            </p>
          ) : null}
          <Details>
            <Detail label="Only when">
              {next.trigger.conditions.map(conditionText).join(' and ') ||
                'Every time'}
            </Detail>
            <Detail label="One person starts it">
              {entryLabels[next.entry]}
            </Detail>
            {next.key ? (
              <Detail label="One run per">{keyWords(next.key)}</Detail>
            ) : null}
            <Detail label="Can enter again">
              {reentryWords(next.no_reentry_seconds)}
            </Detail>
            <Detail label="Ends early on">
              {next.exit_events.join(' or ') || 'Nothing'}
            </Detail>
            <Detail label="Message cap">{capWords(next.not_counted)}</Detail>
            {next.holdout_percent ? (
              <Detail label="Hold out">
                {holdoutWords(next.holdout_percent)}
              </Detail>
            ) : null}
            {next.goal ? (
              <Detail label="Goal">{goalWords(next.goal)}</Detail>
            ) : null}
          </Details>
          <h3 className="font-medium">Steps</h3>
          <StepOutline
            steps={next.steps}
            all={next.steps}
            numbers={numbers}
            channels={channels}
            kinds={kinds}
          />
          {resuming ? null : <Inside deleting={deleting} details={details} />}
        </section>
        <section className={card}>
          <h2 className="text-base font-semibold">The messages</h2>
          <p className="text-xs text-muted">
            {details.event ? (
              <>
                Filled in from the latest event of this name, from user{' '}
                <span className="font-mono">{details.event.user_id}</span>.
              </>
            ) : (
              'No event of this name has arrived yet, so the messages are shown as they are stored.'
            )}
          </p>
          {messages.length === 0 ? <p>It sends no message.</p> : null}
          {messages.map((step) => {
            const at = withTemplates.findIndex(
              (one) => one.id === step.channel_id,
            )
            const list = lists[at]?.data
            const template = list
              ? templateOf(list.templates, step.message)
              : null
            const fields =
              details.messages.find((one) => one.step_id === step.id)?.fields ??
              null
            return (
              <article
                key={step.id}
                aria-label={`Step ${numbers.get(step.id)}`}
                className="space-y-3 border-t border-line pt-3"
              >
                <h3 className="font-medium [overflow-wrap:anywhere]">
                  Step {numbers.get(step.id)}:{' '}
                  {stepWords(step, channels, kinds, next.steps).title}
                </h3>
                {step.send_hours ? (
                  <p>Goes out {sendHoursWords(step.send_hours)}.</p>
                ) : null}
                {step.transactional ? <p>Transactional.</p> : null}
                {template || fields ? (
                  <Preview
                    named
                    data={{ event: details.event, user: null, fields }}
                    template={template}
                    message={step.message}
                  />
                ) : (
                  <MessageValues
                    message={step.message}
                    fields={kindOf(step.channel_id)?.messageFields}
                  />
                )}
              </article>
            )
          })}
        </section>
      </div>
      {live && changes ? (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">
            {details.flow.status === 'on'
              ? 'Changes since the live version'
              : `Changes since version ${live.number}, which was on before`}
          </h2>
          {changes.length === 0 ? (
            <p className="text-muted">None: it is the same.</p>
          ) : (
            <Differences rows={changes} />
          )}
        </section>
      ) : null}
    </>
  )
}
