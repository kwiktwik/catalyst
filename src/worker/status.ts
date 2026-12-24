import { getChannel } from './channels'
import type { Bindings } from './env'
import { deliveryFix, deliverySentence, type ReasonCode } from './explain'
import { limits } from './limits'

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
    /** The rule to test or to turn on. */
    rule: { id: string; name: string; revision: number } | null
  } | null
}

export type Problem = {
  code:
    | 'channel_error'
    | 'rule_channel_removed'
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
  revision: number
  tested_at: number | null
  updated_at: number
}

/** Messages of one rule that ended the same way. */
type EndedRow = {
  rule_id: string
  status: 'sent' | 'skipped' | 'failed'
  reason: string | null
  detail: string | null
  channel_id: string
  n: number
}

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
  rules: RuleRow[],
  now: number,
): SetupStep[] {
  const real = names
    .filter((row) => row.sample === 0)
    .sort((a, b) => b.last_seen_at - a.last_seen_at)[0]
  const sample = names.find((row) => row.sample === 1)
  const working = channels.find((channel) => channel.status === 'ok')
  const broken = channels[0]
  const live = rules.find((rule) => rule.enabled === 1)
  const tested = rules
    .filter((rule) => rule.tested_at !== null)
    .sort((a, b) => (b.tested_at ?? 0) - (a.tested_at ?? 0))[0]
  // What Test and Turn on are about: the tested one, else the newest.
  const rule = live ?? tested ?? rules.at(-1)
  const startEvent = real?.name ?? sample?.name

  const step = (
    id: StepId,
    title: string,
    done: boolean,
    detail: string,
    text: string,
    action: Action | null,
    about?: RuleRow,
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
          rule: about
            ? { id: about.id, name: about.name, revision: about.revision }
            : null,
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
      rules.length > 0,
      rule ? `"${rule.name}" on ${rule.event_name}` : 'What to send, and when',
      channels.length === 0
        ? 'A rule sends through a channel. Connect one first, in step 2.'
        : 'A rule says which event sends a message, and what the message says. It is off until you turn it on.',
      channels.length === 0
        ? null
        : {
            label: 'Create rule',
            path: `rules/new${startEvent ? `?event=${encodeURIComponent(startEvent)}` : ''}`,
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
      rule
        ? `See what "${rule.name}" would say to a real person, and what would stop it. Nothing is sent.`
        : needsRule,
      rule ? { label: 'Test', path: `${rulePath(rule.id)}/test` } : null,
      rule,
    ),
    step(
      'turn_on',
      'Turn it on',
      live !== undefined,
      live
        ? `"${live.name}" is on and waits for ${live.event_name}`
        : 'The first real message shows here',
      rule
        ? `From then on, "${rule.name}" sends for every ${rule.event_name} that matches.`
        : needsRule,
      rule ? { label: 'Turn on', path: rulePath(rule.id) } : null,
      rule,
    ),
  ]
}

/** `"Welcome" cannot send.`, `"Welcome" and 2 more rules cannot send.` */
function cannotSend(rules: RuleRow[]): string {
  const [first, ...rest] = rules
  if (!first) return ''
  const more =
    rest.length === 0 ? '' : ` and ${count(rest.length, 'more rule')}`
  return ` "${first.name}"${more} cannot send.`
}

/** The reasons a person chose themselves: they say nothing about a fault. */
const chosen: ReadonlySet<string> = new Set<ReasonCode>([
  'unless_event_happened',
  'rule_off',
])

/**
 * At least 20 messages in 24 hours with over 10% skipped or failed for one
 * reason: first for each rule by itself, so a busy rule cannot hide a small
 * one, then for all of the product's messages together, so many small rules
 * with the same trouble are seen too.
 */
function stoppedMessages(
  ended: EndedRow[],
  rules: RuleRow[],
  channels: ChannelRow[],
): Problem[] {
  const ruleOf = new Map(rules.map((rule) => [rule.id, rule]))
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
      const key = `${row.status} ${row.reason}`
      byReason.set(key, [...(byReason.get(key) ?? []), row])
    }
    for (const [key, group] of byReason) {
      const n = group.reduce((sum, row) => sum + row.n, 0)
      // The one to name: where most of them are.
      const top = group.reduce((most, row) => (row.n > most.n ? row : most))
      if (n <= total * limits.attention.share) continue
      if (ruleId === null && told.has(key)) continue
      told.add(key)
      const explained = {
        status: top.status,
        reason: top.reason,
        last_error: top.detail,
        attempts: 1,
        due_at: null,
        delivered_at: null,
        read_at: null,
        rule_deleted: !ruleOf.has(top.rule_id),
        channel_removed: !channelIds.has(top.channel_id),
      }
      const link = deliveryFix(explained)?.link
      const name = ruleId === null ? null : ruleOf.get(ruleId)?.name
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
  rules: RuleRow[],
  ended: EndedRow[],
  now: number,
): Problem[] {
  const live = rules.filter((rule) => rule.enabled === 1)
  const problems: Problem[] = []

  for (const channel of channels) {
    if (channel.status !== 'error') continue
    problems.push({
      code: 'channel_error',
      id: channel.id,
      text: `${channel.name} has an error: ${sentence(channel.status_reason ?? 'it stopped working')}${cannotSend(live.filter((rule) => rule.channel_id === channel.id))}`,
      action: reconnect(channel),
    })
  }

  // As dispatch sees it: a channel whose kind is gone is a removed one.
  const usable = new Set(
    channels
      .filter((channel) => getChannel(channel.kind) !== null)
      .map((channel) => channel.id),
  )
  for (const rule of live) {
    if (usable.has(rule.channel_id)) continue
    problems.push({
      code: 'rule_channel_removed',
      id: rule.id,
      text: `"${rule.name}" cannot send: its channel was removed.`,
      action: { label: 'Choose channel', path: rulePath(rule.id) },
    })
  }

  const lastSeen = new Map(
    names
      .filter((row) => row.sample === 0)
      .map((row) => [row.name, row.last_seen_at]),
  )
  for (const rule of live) {
    const seen = lastSeen.get(rule.event_name)
    // Never seen: it has been waited for since the rule was last changed.
    const since = seen ?? rule.updated_at
    if (now - since < limits.attention.silentMs) continue
    problems.push({
      code: 'event_silent',
      id: rule.id,
      text:
        seen === undefined
          ? `"${rule.name}" is on, but ${rule.event_name} has never arrived.`
          : `"${rule.name}" is on, but the last ${rule.event_name} arrived ${ago(now - seen)}.`,
      action: { label: 'Open rule', path: rulePath(rule.id) },
    })
  }

  return [...problems, ...stoppedMessages(ended, rules, channels)]
}

/** The reasons whose words name a variable, a trait or a medium, kept in `last_error`. */
const detailCodes: ReasonCode[] = [
  'missing_variable',
  'no_address',
  'unsubscribed',
]

/** A message that used all its retries ends this long after its first try. */
const retriesMs = limits.retryDelaysMs.reduce((sum, delay) => sum + delay, 0)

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
      `SELECT id, name, event_name, channel_id, enabled, revision, tested_at, updated_at FROM rules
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
       FROM deliveries WHERE product_id = ?1 AND created_at >= ?2`,
      now - limits.totalsMs,
    ),
    // By when a message ended, not when it was made: a rule may wait for days.
    // The bound on created_at is the oldest one that can have ended since.
    of(
      `SELECT rule_id, status, reason, max(channel_id) AS channel_id, count(*) AS n,
         CASE WHEN reason IN (SELECT value FROM json_each(?4)) THEN last_error END AS detail
       FROM deliveries
       WHERE product_id = ?1
         AND created_at >= ?3 - 1000 * (
           SELECT coalesce(max(wait_seconds), 0) FROM rules WHERE product_id = ?1
         )
         AND status IN ('sent', 'skipped', 'failed')
         AND CASE WHEN status = 'sent' THEN sent_at ELSE updated_at END >= ?2
       GROUP BY rule_id, status, reason, detail`,
      now - limits.attention.windowMs,
      now - limits.attention.windowMs - retriesMs,
      JSON.stringify(detailCodes),
    ),
  ])
  const rowsOf = <T>(index: number) => (results[index]?.results ?? []) as T[]
  const names = rowsOf<NameRow>(1)
  const channels = rowsOf<ChannelRow>(2)
  const rules = rowsOf<RuleRow>(3)
  const steps = setupSteps(names, channels, rules, now)
  const live = rules.some((rule) => rule.enabled === 1)
  return {
    product: { name: rowsOf<{ name: string }>(0)[0]?.name ?? '' },
    /** The first message went out: Home shows the daily view instead of the steps. */
    sending: rowsOf(4).length > 0,
    steps,
    /** Offered only while no rule is on, though a sample starts none anyway. */
    can_send_sample: !live,
    problems: findProblems(names, channels, rules, rowsOf<EndedRow>(6), now),
    /** Messages made in the last 7 days. */
    totals: rowsOf<Totals>(5)[0] ?? {
      sent: 0,
      delivered: 0,
      skipped: 0,
      failed: 0,
    },
  }
}
