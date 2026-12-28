import { getChannel } from './channels'
import type { flowStatuses } from './db/schema'
import type { Bindings } from './env'
import {
  deliveryFix,
  deliverySentence,
  flowPlace,
  type ReasonCode,
} from './explain'
import { limits, retriesMs } from './limits'
import { isMessage, liveVersionOf } from './pipeline/converted'
import { previewOn } from './preview'

/**
 * Where a product stands: the five steps to a first message, what needs
 * attention, and the week's totals (docs/HOME.md). Home is drawn
 * from this, and nothing here is stored.
 */

/** What to do, and the screen where it is done. `path` is below `/products/<id>/`. */
export type Action = { label: string; path: string }

export const stepIds = [
  'connect_app',
  'connect_channel',
  'write_message',
  'test',
  'turn_on',
] as const

export type StepId = (typeof stepIds)[number]

export type SetupStep = {
  id: StepId
  title: string
  done: boolean
  /** One short line on where it stands. */
  detail: string
  /** `null` once it is done. */
  next: {
    text: string
    /** `null` when it is done outside the app, or waits for an earlier step. */
    action: Action | null
    /** Another way to do the same. */
    other: Action | null
    /** The rule to test or to turn on, `null` when it is a flow. */
    rule: {
      id: string
      name: string
      revision: number
      transactional: boolean
    } | null
    /** The flow to test or to turn on, `null` when it is a rule. */
    flow: { id: string; name: string } | null
  } | null
}

export type Problem = {
  code:
    | 'channel_error'
    | 'rule_channel_removed'
    | 'flow_channel_removed'
    | 'event_silent'
    | 'messages_stopped'
  /** What it is about, for a list's key. */
  id: string
  text: string
  action: Action
}

export type Totals = {
  sent: number
  delivered: number
  skipped: number
  failed: number
}

type NameRow = { name: string; last_seen_at: number; sample: number }

type ChannelRow = {
  id: string
  name: string
  kind: string
  status: 'ok' | 'error'
  status_reason: string | null
}

type RuleRow = {
  id: string
  name: string
  event_name: string
  channel_id: string
  enabled: number
  transactional: number
  revision: number
  tested_at: number | null
  created_at: number
  updated_at: number
  /** A flow took it over. It sends nothing new, and the flow speaks for it. */
  retired_at: number | null
}

type FlowRow = {
  id: string
  name: string
  status: (typeof flowStatuses)[number]
  revision: number
  tested_at: number | null
  created_at: number
  /** Of the version people enter, or of the draft before the first publish. */
  event_name: string
  channel_ids: string
  /** When that version was made; `null` before the first publish. */
  published_at: number | null
  /** The draft has a message with something in it. */
  written: number
}

/** A rule or a flow: what makes messages. */
type Source = {
  kind: 'rule' | 'flow'
  id: string
  name: string
  /** `''` for a draft of a flow that has none yet. */
  event_name: string
  channel_ids: string[]
  on: boolean
  /** A flow says it per message, when it is published. */
  transactional: boolean
  revision: number
  tested_at: number | null
  created_at: number
  /** Since when it waits for its event as it is now. */
  waits_since: number
}

function sourceOfRule(rule: RuleRow): Source {
  return {
    ...rule,
    kind: 'rule',
    channel_ids: [rule.channel_id],
    on: rule.enabled === 1,
    transactional: rule.transactional === 1,
    waits_since: rule.updated_at,
  }
}

function sourceOfFlow(flow: FlowRow): Source {
  return {
    ...flow,
    kind: 'flow',
    channel_ids: JSON.parse(flow.channel_ids) as string[],
    on: flow.status === 'on',
    transactional: false,
    waits_since: flow.published_at ?? flow.created_at,
  }
}

/** Messages of one rule, or of one step of a flow, that ended the same way. */
type EndedRow = {
  rule_id: string
  /** The step of a flow they are from, `null` for a rule's. */
  step_id: string | null
  status: 'sent' | 'skipped' | 'failed'
  reason: string | null
  detail: string | null
  channel_id: string
  n: number
}

/** The part of the builder that `Test` opens (`src/client/flows/steps.tsx`). */
export const testPart = ':test'

const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/** "just now", "2 minutes ago", "3 days ago". */
function ago(ms: number): string {
  if (ms < minuteMs) return 'just now'
  if (ms < hourMs) return `${count(Math.floor(ms / minuteMs), 'minute')} ago`
  if (ms < dayMs) return `${count(Math.floor(ms / hourMs), 'hour')} ago`
  return `${count(Math.floor(ms / dayMs), 'day')} ago`
}

function rulePath(id: string): string {
  return `rules/${encodeURIComponent(id)}`
}

function pathOf({ kind, id }: Source): string {
  return kind === 'rule' ? rulePath(id) : flowPlace(id)
}

function openSource(source: Source): Action {
  return { label: `Open ${source.kind}`, path: pathOf(source) }
}

function channelPath(id: string): string {
  return `channels/${encodeURIComponent(id)}/edit`
}

function reconnect(channel: ChannelRow): Action {
  return { label: 'Reconnect', path: channelPath(channel.id) }
}

/** A sentence, whether or not its writer ended it with a period. */
function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

function kindLabel(channel: ChannelRow): string {
  const label = getChannel(channel.kind)?.label ?? channel.kind
  return label === channel.name ? label : `${channel.name} (${label})`
}

function setupSteps(
  names: NameRow[],
  channels: ChannelRow[],
  /** Oldest first, without the flows that have no message yet. */
  sources: Source[],
  flowsOn: boolean,
  now: number,
): SetupStep[] {
  const real = names
    .filter((row) => row.sample === 0)
    .sort((a, b) => b.last_seen_at - a.last_seen_at)[0]
  const sample = names.find((row) => row.sample === 1)
  const working = channels.find((channel) => channel.status === 'ok')
  const broken = channels[0]
  const live = sources.find((source) => source.on)
  const tested = sources
    .filter((source) => source.tested_at !== null)
    .sort((a, b) => (b.tested_at ?? 0) - (a.tested_at ?? 0))[0]
  // What Test and Turn on are about: the tested one, else the newest.
  const source = live ?? tested ?? sources.at(-1)
  const startEvent = real?.name ?? sample?.name

  const step = (
    id: StepId,
    title: string,
    done: boolean,
    detail: string,
    text: string,
    action: Action | null,
    { about, other }: { about?: Source; other?: Action | null } = {},
  ): SetupStep => ({
    id,
    title,
    done,
    detail,
    next: done
      ? null
      : {
          text,
          action,
          other: other ?? null,
          rule:
            about?.kind === 'rule'
              ? {
                  id: about.id,
                  name: about.name,
                  revision: about.revision,
                  transactional: about.transactional,
                }
              : null,
          flow:
            about?.kind === 'flow' ? { id: about.id, name: about.name } : null,
        },
  })
  const needsRule = 'Write a message first, in step 3.'

  return [
    step(
      'connect_app',
      'Connect your app',
      real !== undefined,
      real
        ? `${real.name} received ${ago(now - real.last_seen_at)}`
        : sample
          ? 'Only a sample event so far. Waiting for one from your app'
          : 'Waiting for the first event',
      'Your server tells Catalyst what your users do. Paste the prompt into your coding agent, or make the call yourself. The first event ticks this step.',
      null,
    ),
    step(
      'connect_channel',
      'Connect a channel',
      working !== undefined,
      working
        ? `${kindLabel(working)} · working`
        : broken
          ? `${kindLabel(broken)} · error`
          : 'Where your messages go out',
      broken
        ? `${broken.name} has an error: ${sentence(broken.status_reason ?? 'it stopped working')}`
        : 'A channel sends your messages with your own account at a provider. The form says what you need and where to find it.',
      broken
        ? reconnect(broken)
        : { label: 'Connect a channel', path: 'channels/new' },
    ),
    step(
      'write_message',
      'Write your first message',
      sources.length > 0,
      source
        ? `"${source.name}"${source.event_name ? ` on ${source.event_name}` : ''}`
        : 'What to send, and when',
      channels.length === 0
        ? 'A message goes out through a channel. Connect one first, in step 2.'
        : `A rule says which event sends a message, and what the message says. ${flowsOn ? 'A flow sends more than one, or waits and checks in between. Both are' : 'It is'} off until you turn ${flowsOn ? 'them' : 'it'} on.`,
      channels.length === 0
        ? null
        : {
            label: 'Create rule',
            path: `rules/new${startEvent ? `?event=${encodeURIComponent(startEvent)}` : ''}`,
          },
      {
        other:
          flowsOn && channels.length > 0
            ? { label: 'Create flow', path: 'flows/new' }
            : null,
      },
    ),
    step(
      'test',
      'Test it',
      live !== undefined || tested !== undefined,
      live
        ? `"${live.name}" is on`
        : tested
          ? `"${tested.name}" tested ${ago(now - (tested.tested_at ?? now))}`
          : 'Sends nothing to anyone',
      source
        ? `See what "${source.name}" would say to a real person, and what would stop it. Nothing is sent.`
        : needsRule,
      source
        ? {
            label: 'Test',
            path:
              source.kind === 'rule'
                ? `${rulePath(source.id)}/test`
                : flowPlace(source.id, testPart),
          }
        : null,
      { about: source },
    ),
    step(
      'turn_on',
      'Turn it on',
      live !== undefined,
      live
        ? `"${live.name}" is on and waits for ${live.event_name}`
        : 'The first real message shows here',
      source
        ? source.kind === 'rule'
          ? `From then on, "${source.name}" sends for every ${source.event_name} that matches.`
          : `From then on, "${source.name}" starts for every ${source.event_name || 'event'} that matches. Turn it on in the flow itself.`
        : needsRule,
      source
        ? source.kind === 'rule'
          ? { label: 'Turn on', path: rulePath(source.id) }
          : openSource(source)
        : null,
      { about: source },
    ),
  ]
}

/** `"Welcome" cannot send.`, `"Welcome" and 2 more rules cannot send.` */
function cannotSend(sources: Source[]): string {
  const [first, ...rest] = sources
  if (!first) return ''
  const kinds = new Set(rest.map((source) => source.kind))
  const [kind] = kinds
  const more =
    rest.length === 0
      ? ''
      : ` and ${kinds.size === 1 ? count(rest.length, `more ${kind}`) : `${rest.length} more`}`
  return ` "${first.name}"${more} cannot send.`
}

/** The reasons a person chose themselves: they say nothing about a fault. */
const chosen: ReadonlySet<string> = new Set<ReasonCode>([
  'unless_event_happened',
  'rule_off',
  'exit_event_happened',
  'replaced',
  'flow_off',
  'removed_from_flow',
  'merged',
  'version_stopped',
  'frequency_cap',
])

/** The step of a flow a row is from, or its rule. */
const placeOf = (row: EndedRow) => `${row.rule_id} ${row.step_id ?? ''}`

/**
 * At least 20 messages in 24 hours with over 10% skipped or failed for one
 * reason: first for each rule and flow by itself, so a busy one cannot hide a
 * small one, then for all of the product's messages together, so many small
 * ones with the same trouble are seen too.
 */
function stoppedMessages(
  ended: EndedRow[],
  sources: Source[],
  channels: ChannelRow[],
  flowsOn: boolean,
): Problem[] {
  const sourceOf = new Map(sources.map((source) => [source.id, source]))
  const channelIds = new Set(channels.map((channel) => channel.id))
  const problems: Problem[] = []
  const told = new Set<string>()

  const look = (rows: EndedRow[], ruleId: string | null) => {
    const total = rows.reduce((sum, row) => sum + row.n, 0)
    if (total < limits.attention.messages) return
    const byReason = new Map<string, EndedRow[]>()
    for (const row of rows) {
      if (row.status === 'sent' || row.reason === null) continue
      if (chosen.has(row.reason)) continue
      if (row.reason === 'held_too_long' && row.detail === 'pause') continue
      const key = `${row.status} ${row.reason}`
      byReason.set(key, [...(byReason.get(key) ?? []), row])
    }
    for (const [key, group] of byReason) {
      const n = group.reduce((sum, row) => sum + row.n, 0)
      if (n <= total * limits.attention.share) continue
      // The one to name: where most of them are. One step can have several
      // rows, one for each missing variable, trait or medium.
      const at = new Map<string, number>()
      for (const row of group) {
        at.set(placeOf(row), (at.get(placeOf(row)) ?? 0) + row.n)
      }
      const inPlace = (row: EndedRow) => at.get(placeOf(row)) ?? 0
      const top = group.reduce((most, row) =>
        (inPlace(row) - inPlace(most) || row.n - most.n) > 0 ? row : most,
      )
      if (ruleId === null && told.has(key)) continue
      told.add(key)
      const explained = {
        status: top.status,
        reason: top.reason,
        last_error: top.detail,
        attempts: 1,
        not_now: 0,
        due_at: null,
        held_until: null,
        waits_for: null,
        delivered_at: null,
        read_at: null,
        bounced_at: null,
        complained_at: null,
        flow_id: top.step_id === null ? null : top.rule_id,
        rule_deleted: !sourceOf.has(top.rule_id),
        channel_removed: !channelIds.has(top.channel_id),
      }
      const link = deliveryFix(explained)?.link
      const name = ruleId === null ? null : sourceOf.get(ruleId)?.name
      const messages = new URLSearchParams({ status: top.status })
      if (ruleId !== null) messages.set('rule_id', ruleId)
      const verb = top.status === 'skipped' ? 'were skipped' : 'failed'
      problems.push({
        code: 'messages_stopped',
        id: `${ruleId ?? 'all'} ${key}`,
        text: `${name ? `"${name}": ` : ''}${n} of ${total} messages ${verb} in 24 hours. ${sentence(deliverySentence(explained, String))}`,
        action:
          link?.place === 'rule'
            ? { label: link.label, path: rulePath(top.rule_id) }
            : link?.place === 'flow' && flowsOn
              ? { label: link.label, path: flowPlace(top.rule_id, top.step_id) }
              : link?.place === 'channel'
                ? { label: link.label, path: channelPath(top.channel_id) }
                : { label: 'See messages', path: `messages?${messages}` },
      })
    }
  }

  for (const ruleId of new Set(ended.map((row) => row.rule_id))) {
    look(
      ended.filter((row) => row.rule_id === ruleId),
      ruleId,
    )
  }
  look(ended, null)
  return problems
}

function findProblems(
  names: NameRow[],
  channels: ChannelRow[],
  /** Of flows only while they are on in this installation: they send nothing else. */
  sources: Source[],
  now: number,
): Problem[] {
  const live = sources.filter((source) => source.on)
  const problems: Problem[] = []

  for (const channel of channels) {
    if (channel.status !== 'error') continue
    problems.push({
      code: 'channel_error',
      id: channel.id,
      text: `${channel.name} has an error: ${sentence(channel.status_reason ?? 'it stopped working')}${cannotSend(live.filter((source) => source.channel_ids.includes(channel.id)))}`,
      action: reconnect(channel),
    })
  }

  // As dispatch sees it: a channel whose kind is gone is a removed one.
  const usable = new Set(
    channels
      .filter((channel) => getChannel(channel.kind) !== null)
      .map((channel) => channel.id),
  )
  for (const source of live) {
    const removed = source.channel_ids.filter((id) => !usable.has(id))
    if (removed.length === 0) continue
    problems.push({
      code: `${source.kind}_channel_removed`,
      id: source.id,
      text: `"${source.name}" cannot send${removed.length < source.channel_ids.length ? ' all of its messages: a channel of it' : ': its channel'} was removed.`,
      action: { label: 'Choose channel', path: pathOf(source) },
    })
  }

  const lastSeen = new Map(
    names
      .filter((row) => row.sample === 0)
      .map((row) => [row.name, row.last_seen_at]),
  )
  for (const source of live) {
    const seen = lastSeen.get(source.event_name)
    // Never seen: it has been waited for since the rule was last changed, or the flow published.
    const since = seen ?? source.waits_since
    if (now - since < limits.attention.silentMs) continue
    problems.push({
      code: 'event_silent',
      id: source.id,
      text:
        seen === undefined
          ? `"${source.name}" is on, but ${source.event_name} has never arrived.`
          : `"${source.name}" is on, but the last ${source.event_name} arrived ${ago(now - seen)}.`,
      action: openSource(source),
    })
  }
  return problems
}

/** The reasons whose words name a variable, a trait or a medium, kept in `last_error`. */
const detailCodes: ReasonCode[] = [
  'missing_variable',
  'no_address',
  'address_bounced',
  'unsubscribed',
  // What it waited for.
  'held_too_long',
]

/** A message held for its allowed hours before its first try, and once more on a retry. */
const heldMs = 2 * 24 * 60 * 60 * 1000

export async function productStatus(
  env: Bindings,
  productId: string,
  now: number,
) {
  const of = (sql: string, ...values: unknown[]) =>
    env.DB.prepare(sql).bind(productId, ...values)
  const results = await env.DB.batch([
    of('SELECT name FROM products WHERE id = ?1'),
    of(
      'SELECT name, last_seen_at, sample FROM event_names WHERE product_id = ?1',
    ),
    of(
      `SELECT id, name, kind, status, status_reason FROM channels
       WHERE product_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id`,
    ),
    of(
      `SELECT id, name, event_name, channel_id, enabled, transactional, revision, tested_at, created_at, updated_at, retired_at FROM rules
       WHERE product_id = ?1 AND deleted_at IS NULL ORDER BY created_at, id`,
    ),
    of(
      'SELECT 1 AS hit FROM deliveries WHERE product_id = ?1 AND sent_at IS NOT NULL LIMIT 1',
    ),
    of(
      `SELECT count(CASE WHEN status = 'sent' THEN 1 END) AS sent,
         count(CASE WHEN status = 'sent' THEN delivered_at END) AS delivered,
         count(CASE WHEN status = 'skipped' THEN 1 END) AS skipped,
         count(CASE WHEN status = 'failed' THEN 1 END) AS failed
       FROM deliveries WHERE product_id = ?1 AND created_at >= ?2 AND ${isMessage}`,
      now - limits.totalsMs,
    ),
    // By when a message ended, not when it was made: a rule may wait for days.
    // The bound on created_at is the oldest one that can have ended since.
    of(
      `SELECT rule_id, flow_step_id AS step_id, status, reason, max(channel_id) AS channel_id, count(*) AS n,
         CASE WHEN reason IN (SELECT value FROM json_each(?4)) THEN last_error END AS detail
       FROM deliveries
       WHERE product_id = ?1
         AND created_at >= ?3 - 1000 * (
           SELECT coalesce(max(wait_seconds), 0) FROM rules WHERE product_id = ?1
         ) - iif(EXISTS (
           SELECT 1 FROM channels WHERE product_id = ?1
             AND (pace_per_minute IS NOT NULL OR pace_per_day IS NOT NULL)
         ), ${limits.pace.waitMs}, 0)
         AND status IN ('sent', 'skipped', 'failed') AND ${isMessage}
         AND CASE WHEN status = 'sent' THEN sent_at ELSE updated_at END >= ?2
       GROUP BY rule_id, flow_step_id, status, reason, detail`,
      now - limits.attention.windowMs,
      now - limits.attention.windowMs - retriesMs - heldMs,
      JSON.stringify(detailCodes),
    ),
    of(
      `SELECT f.id, f.name, f.status, f.draft_revision AS revision, f.tested_at, f.created_at,
         v.created_at AS published_at,
         json_extract(coalesce(v.definition, f.draft), '$.trigger.event') AS event_name,
         (SELECT json_group_array(DISTINCT t.value)
            FROM json_tree(coalesce(v.definition, f.draft), '$.steps') t
            WHERE t.key = 'channel_id' AND t.type = 'text') AS channel_ids,
         EXISTS (SELECT 1 FROM json_tree(f.draft, '$.steps') t
            WHERE t.key = 'message' AND t.type = 'object' AND t.value <> '{}') AS written
       FROM flows f LEFT JOIN flow_versions v ON v.id = ${liveVersionOf}
       WHERE f.product_id = ?1 AND f.deleted_at IS NULL ORDER BY f.created_at, f.id`,
    ),
  ])
  const rowsOf = <T>(index: number) => (results[index]?.results ?? []) as T[]
  const names = rowsOf<NameRow>(1)
  const channels = rowsOf<ChannelRow>(2)
  const allRules = rowsOf<RuleRow>(3)
  const rules = allRules
    .filter((rule) => rule.retired_at === null)
    .map(sourceOfRule)
  const flows = rowsOf<FlowRow>(7)
  const flowsOn = previewOn(env, 'flows')
  const ofFlows = flows.map(sourceOfFlow)
  // With the switch off a flow does nothing.
  const working = flowsOn ? [...rules, ...ofFlows] : rules
  // Earlier messages keep the name of their flow, or of a rule that became one.
  const everything = [...allRules.map(sourceOfRule), ...ofFlows]
  const begun = new Set(
    flows
      .filter((flow) => flow.written === 1 || flow.status === 'on')
      .map((flow) => flow.id),
  )
  const steps = setupSteps(
    names,
    channels,
    working
      .filter((source) => source.kind === 'rule' || begun.has(source.id))
      .sort((a, b) => a.created_at - b.created_at),
    flowsOn,
    now,
  )
  const live = working.some((source) => source.on)
  return {
    product: { name: rowsOf<{ name: string }>(0)[0]?.name ?? '' },
    /** The first message went out: Home shows the daily view instead of the steps. */
    sending: rowsOf(4).length > 0,
    steps,
    /** Offered only while no rule and no flow is on, though a sample starts none anyway. */
    can_send_sample: !live,
    problems: [
      ...findProblems(names, channels, working, now),
      ...stoppedMessages(rowsOf<EndedRow>(6), everything, channels, flowsOn),
    ],
    /** Messages made in the last 7 days. */
    totals: rowsOf<Totals>(5)[0] ?? {
      sent: 0,
      delivered: 0,
      skipped: 0,
      failed: 0,
    },
  }
}
