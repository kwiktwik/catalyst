import { ButtonLink, Callout } from '../ui'
import type { Channel, Rule } from './model'

/** One clear "what to do next" strip above the rules list. */
export function NextStepBanner({
  productId,
  rules,
  channels,
  seenNames,
  eventsLoaded,
}: {
  productId: string
  rules: Rule[]
  channels: Channel[]
  seenNames: Set<string>
  eventsLoaded: boolean
}) {
  // With no channel at all, no rule can send and the editor has none to pick.
  if (channels.length === 0) {
    return (
      <Callout
        tone="bad"
        action={
          <ButtonLink to={`/products/${productId}/channels`}>
            Connect a channel
          </ButtonLink>
        }
      >
        <p className="font-medium">No channel is connected.</p>
        <p>
          A rule sends through a channel. Connect one, then choose it on each
          rule below.
        </p>
      </Callout>
    )
  }

  const active = rules.filter((rule) => rule.enabled)
  if (active.length === 0) {
    return (
      <Callout tone="idle">
        All rules are turned off. Turn one on to start sending messages.
      </Callout>
    )
  }

  const removedCount = active.filter((rule) => !rule.channel).length
  if (removedCount > 0) {
    return (
      <Callout tone="bad">
        <p className="font-medium">
          {removedCount === 1
            ? '1 active rule has a removed channel.'
            : `${removedCount} active rules have removed channels.`}
        </p>
        <p>
          Edit the rule below to choose another channel so it can send again.
        </p>
      </Callout>
    )
  }

  const brokenCount = active.filter(
    (rule) =>
      channels.find((channel) => channel.id === rule.channel_id)?.status ===
      'error',
  ).length
  if (brokenCount > 0) {
    return (
      <Callout
        tone="bad"
        action={
          <ButtonLink to={`/products/${productId}/channels`}>
            Open Channels
          </ButtonLink>
        }
      >
        <p className="font-medium">
          {brokenCount === 1
            ? '1 active rule uses a channel with an error.'
            : `${brokenCount} active rules use channels with errors.`}
        </p>
        <p>Reconnect the channel before this rule can deliver messages.</p>
      </Callout>
    )
  }

  if (eventsLoaded) {
    const waiting = active.filter((rule) => !seenNames.has(rule.event_name))
    if (waiting.length > 0) {
      return (
        <Callout
          tone="warn"
          action={
            <ButtonLink to={`/products/${productId}/home`}>
              Open Home
            </ButtonLink>
          }
        >
          <p className="font-medium">
            {waiting.length === 1
              ? '1 active rule is waiting for its event to arrive.'
              : `${waiting.length} active rules are waiting for their events to arrive.`}
          </p>
          <p>
            Choose <strong>Copy for agent</strong> in a rule's ⋯ menu to get the
            exact event and trait calls for your app, or open Home to wire
            everything at once.
          </p>
        </Callout>
      )
    }
  }

  return (
    <Callout
      tone="idle"
      action={
        <ButtonLink to={`/products/${productId}/messages`}>
          Open Messages
        </ButtonLink>
      }
    >
      Active rules are ready to match incoming events. Messages shows what was
      sent, scheduled, skipped or failed.
    </Callout>
  )
}

/** One step of the way to a first message. */
export function StepPill({
  number,
  label,
  state,
}: {
  number: number
  label: string
  state: 'done' | 'current' | 'next'
}) {
  const dot =
    state === 'done'
      ? 'bg-good text-on-accent'
      : state === 'current'
        ? 'bg-accent text-on-accent'
        : 'bg-idle-soft text-muted'
  const text = state === 'next' ? 'text-muted' : 'font-medium text-ink'
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <span
        className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-xs font-medium ${dot}`}
      >
        {number}
      </span>
      <span className={text}>{label}</span>
    </span>
  )
}
