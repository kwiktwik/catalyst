import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Field } from '../../worker/channels/types'
import { limits } from '../../worker/limits'
import type { LastChange } from '../../worker/services/changes'
import { api, unwrap } from '../api'
import { useAskOnConflict } from '../changes'
import { statusKey } from '../home/model'
import { useConfirm, useToast } from '../ui'

/** What the rule screens share: the shapes, how a form holds a rule, and the requests. */

export type Kind = {
  kind: string
  label: string
  recipientTrait: string | null
  messageFields: Field[]
  /** The provider's templates can be listed. */
  templates?: boolean
}

export type Channel = {
  id: string
  name: string
  kind: string
  kind_label: string
  status: 'ok' | 'error'
  status_reason: string | null
}

export type SeenEventName = {
  name: string
  first_seen_at: string
  last_seen_at: string
  /** Only a sample event had this name so far. */
  sample: boolean
}

export type Op =
  | 'eq'
  | 'neq'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'contains'
  | 'exists'
  | 'not_exists'

export type Condition = {
  path: string
  op: Op
  value?: string | number | boolean
}

export type Rule = {
  id: string
  name: string
  event_name: string
  conditions: Condition[]
  wait_seconds: number
  unless_event: string | null
  channel_id: string
  channel: { name: string; kind: string } | null
  message: Record<string, unknown>
  enabled: boolean
  updated_at: string
  /** Sent back with an edit, so an edit made meanwhile is not lost. */
  revision: number
  last_change: LastChange | null
}

export type ValueType = 'text' | 'number' | 'true' | 'false'

/** One row of the conditions builder, as typed. */
export type Row = {
  key: number
  path: string
  op: Op
  text: string
  type: ValueType
}

export const opLabels: { op: Op; label: string }[] = [
  { op: 'eq', label: 'is' },
  { op: 'neq', label: 'is not' },
  { op: 'gt', label: 'is more than' },
  { op: 'gte', label: 'is at least' },
  { op: 'lt', label: 'is less than' },
  { op: 'lte', label: 'is at most' },
  { op: 'contains', label: 'contains' },
  { op: 'exists', label: 'is set' },
  { op: 'not_exists', label: 'is not set' },
]

export const numericOps: Op[] = ['gt', 'gte', 'lt', 'lte']
export const valuelessOps: Op[] = ['exists', 'not_exists']
export const maxConditions = 10

let rowKey = 0

/** An empty row of the conditions builder. */
export function newRow(): Row {
  return { key: ++rowKey, path: '', op: 'eq', text: '', type: 'text' }
}

export type WaitUnit = 'minutes' | 'hours' | 'days'

const unitSeconds: Record<WaitUnit, number> = {
  minutes: 60,
  hours: 3600,
  days: 86_400,
}

/** A stored wait as the editor shows it: the largest unit it is a whole number of. */
export function waitOf(seconds: number): { amount: string; unit: WaitUnit } {
  if (seconds === 0) return { amount: '0', unit: 'minutes' }
  for (const unit of ['days', 'hours'] as const) {
    if (seconds % unitSeconds[unit] === 0) {
      return { amount: String(seconds / unitSeconds[unit]), unit }
    }
  }
  return { amount: String(seconds / 60), unit: 'minutes' }
}

/** The wait as the API takes it. Text that is not a number is sent as it is, so the server names the problem. */
export function waitSecondsOf(amount: string, unit: WaitUnit): number | string {
  const text = amount.trim()
  if (text === '') return 0
  const number = Number(text)
  return Number.isFinite(number) ? Math.round(number * unitSeconds[unit]) : text
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`
}

/** "2 hours", "1 day 6 hours". */
export function durationLabel(seconds: number): string {
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const parts = [
    days ? plural(days, 'day') : '',
    hours ? plural(hours, 'hour') : '',
    minutes ? plural(minutes, 'minute') : '',
    rest ? plural(rest, 'second') : '',
  ].filter(Boolean)
  return parts.join(' ')
}

/** "at once", "after 2 hours". */
export function waitLabel(seconds: number): string {
  return seconds <= 0 ? 'at once' : `after ${durationLabel(seconds)}`
}

export function rowOf(condition: Condition): Row {
  const value = condition.value
  const type: ValueType =
    typeof value === 'number'
      ? 'number'
      : typeof value === 'boolean'
        ? value
          ? 'true'
          : 'false'
        : 'text'
  return {
    key: ++rowKey,
    path: condition.path,
    op: condition.op,
    text:
      typeof value === 'string' || typeof value === 'number'
        ? String(value)
        : '',
    type,
  }
}

/** A row as the API takes it. A number that does not parse is sent as text, so the server names the problem. */
export function conditionOf(row: Row): Condition {
  const path = row.path.trim()
  if (valuelessOps.includes(row.op)) return { path, op: row.op }
  const type = numericOps.includes(row.op) ? 'number' : row.type
  if (type === 'true') return { path, op: row.op, value: true }
  if (type === 'false') return { path, op: row.op, value: false }
  if (type === 'number') {
    const number = Number(row.text.trim())
    return {
      path,
      op: row.op,
      value:
        row.text.trim() !== '' && Number.isFinite(number) ? number : row.text,
    }
  }
  return { path, op: row.op, value: row.text }
}

export const waitPresets: { label: string; amount: string; unit: WaitUnit }[] =
  [
    { label: 'Now', amount: '0', unit: 'minutes' },
    { label: '15 min', amount: '15', unit: 'minutes' },
    { label: '1 hour', amount: '1', unit: 'hours' },
    { label: '1 day', amount: '1', unit: 'days' },
    { label: '3 days', amount: '3', unit: 'days' },
  ]

/** "every time", "1 condition", "3 conditions". */
export function conditionSummary(count: number): string {
  if (count === 0) return 'every time'
  return count === 1 ? '1 condition' : `${count} conditions`
}

export function rulesKey(productId: string) {
  return ['rules', productId] as const
}

export function rulesQuery(productId: string) {
  return {
    queryKey: rulesKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  }
}

/**
 * Puts a rule a save answered with into the list the screens show. Until the
 * list is read again, its older revision would make the next click a conflict
 * with the person's own save.
 */
export function useKeepRule(productId: string) {
  const queryClient = useQueryClient()
  return (saved: Rule) =>
    queryClient.setQueryData(
      rulesKey(productId),
      (old: { rules: Rule[] } | undefined) =>
        old && {
          rules: old.rules.map((rule) => (rule.id === saved.id ? saved : rule)),
        },
    )
}

export function channelsQuery(productId: string) {
  return {
    queryKey: ['channels', productId] as const,
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  }
}

export const kindsQuery = {
  queryKey: ['channel-kinds'] as const,
  queryFn: () => unwrap(api['channel-kinds'].$get()),
}

export function eventNamesQuery(productId: string) {
  return {
    queryKey: ['event-names', productId] as const,
    queryFn: () =>
      unwrap(
        api.products[':id']['event-names'].$get({ param: { id: productId } }),
      ),
  }
}

/** `/rules`, or with a rule's id (or `new`) that rule's page. */
export function rulePath(productId: string, ruleId?: string): string {
  const list = `/products/${productId}/rules`
  return ruleId ? `${list}/${encodeURIComponent(ruleId)}` : list
}

export type Reach = {
  event_name: string
  arrived: number
  tried: number
  matched: number
}

/** What turning a rule on would do, from the events that came in so far. */
function reachSentence({ event_name, arrived, tried, matched }: Reach): string {
  const past = 'Only new events send a message, past ones do not.'
  if (tried === 0) {
    return `${event_name} has not arrived from your app yet. The rule waits for it. ${past}`
  }
  const latest =
    tried === 1 ? 'The latest one' : `${matched} of the latest ${tried}`
  const would =
    tried === 1
      ? matched === 1
        ? 'would match'
        : 'would not match'
      : 'would match'
  return `${event_name} arrived ${plural(arrived, 'time')} in the last ${limits.reachDays} days. ${latest} ${would} this rule. ${past}`
}

/**
 * Turns a rule on or off. Turning on first shows how many events it would
 * match, and does nothing until the person says yes. Its answer may carry a
 * `warning` to show.
 */
export function useSwitchRule(
  productId: string,
  /** The rule went from one revision to the next, and only its switch changed. */
  onSwitched?: (from: number, to: number) => void,
) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const confirm = useConfirm()
  const askOnConflict = useAskOnConflict()
  const keepRule = useKeepRule(productId)
  const save = useMutation({
    mutationFn: ({
      enabled,
      ...rule
    }: {
      id: string
      name: string
      revision: number
      enabled: boolean
    }) =>
      askOnConflict(rule, enabled ? 'Turn on' : 'Turn off', (revision) =>
        unwrap(
          api.products[':id'].rules[':ruleId'].$patch({
            param: { id: productId, ruleId: rule.id },
            json: { enabled, revision },
          }),
        ).then((data) => {
          onSwitched?.(revision, data.rule.revision)
          return data
        }),
      ),
    onSuccess: (data) => {
      if (!data) return
      keepRule(data.rule)
      toast(`${data.rule.name} is ${data.rule.enabled ? 'on' : 'off'}`)
    },
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: rulesKey(productId) }),
        queryClient.invalidateQueries({ queryKey: statusKey(productId) }),
      ]),
  })
  const reach = useMutation({
    mutationFn: (ruleId: string) =>
      unwrap(
        api.products[':id'].rules[':ruleId'].reach.$get({
          param: { id: productId, ruleId },
        }),
      ),
  })
  return {
    /** Not while the question is open, so the button can take the focus back. */
    isPending: save.isPending,
    error: reach.error ?? save.error,
    data: save.data,
    /** `rule.enabled` is what it is now. */
    mutate: async (rule: {
      id: string
      name: string
      revision: number
      enabled: boolean
    }) => {
      if (reach.isPending) return
      save.reset()
      if (!rule.enabled) {
        // `error` shows why it could not be read.
        const found = await reach.mutateAsync(rule.id).catch(() => null)
        if (!found) return
        const yes = await confirm({
          title: `Turn on "${rule.name}"?`,
          body: reachSentence(found),
          confirm: 'Turn on',
        })
        if (!yes) return
      }
      save.mutate({
        id: rule.id,
        name: rule.name,
        revision: rule.revision,
        enabled: !rule.enabled,
      })
    },
  }
}
