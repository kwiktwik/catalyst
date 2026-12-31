import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { templateOf } from '../../worker/channels/templates'
import { transactionalSentence } from '../../worker/explain'
import { api, unwrap } from '../api'
import { conflictOf, EditConflict, useReadAgain } from '../changes'
import {
  type Message,
  MessageEditor,
  messageProblem,
  readMessage,
  templatesQuery,
} from '../message-editor'
import { MessageKindInput } from '../message-kind'
import { takesMessageOf } from '../message-move'
import { useRuleList, useTransactionalOn } from '../pages/Product'
import { RetryHoursInput } from '../retry-hours'
import {
  Button,
  ButtonLink,
  Callout,
  cardLook,
  ErrorLine,
  errorFor,
  inputLook,
  labelLook,
  useConfirm,
  useToast,
} from '../ui'
import { UnsavedGuard } from '../unsaved'
import { TimingFields, TriggerFields } from './inputs'
import {
  type Channel,
  type Condition,
  conditionOf,
  conditionSummary,
  type Kind,
  type Row,
  type Rule,
  rowOf,
  rulesKey,
  rulesQuery,
  type SeenEventName,
  useKeepRule,
  type WaitUnit,
  waitLabel,
  waitOf,
  waitSecondsOf,
} from './model'
import { ChannelNote, OnOff } from './notes'
import { Preview, type PreviewData, usePreview, VariableList } from './preview'

type Body = {
  name: string
  event_name: string
  conditions: Condition[]
  wait_seconds: number | string
  unless_event: string | null
  channel_id: string
  message: Message
  retry_hours: number[] | string
  /** Only where it can be chosen, or taken back. */
  transactional?: boolean
}

/** Two bodies with the same text save the same rule. An empty message field is as good as none. */
function fingerprint(body: Body): string {
  const message = Object.entries(body.message)
    .filter(([, value]) =>
      Array.isArray(value) ? value.length > 0 : value != null && value !== '',
    )
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return JSON.stringify({ ...body, message })
}

/** The form of a new rule (`rule` is `null`) or of one that exists. */
export function RuleEditor({
  productId,
  rule,
  startEvent,
  channels,
  kinds,
  seenEvents,
  onCreated,
  onReload,
}: {
  productId: string
  rule: Rule | null
  /** The event a new rule starts with. */
  startEvent: string
  channels: Channel[]
  kinds: Kind[]
  seenEvents: SeenEventName[]
  onCreated: (rule: Rule) => void
  /** Starts the form again from the rule as it is now. */
  onReload: () => void
}) {
  const queryClient = useQueryClient()
  const ruleList = useRuleList()
  const readAgain = useReadAgain()
  const keepRule = useKeepRule(productId)
  const toast = useToast()
  const confirm = useConfirm()
  const form = useRef<HTMLFormElement>(null)
  // The revision the form was filled in from. `rule` may be a newer one: it is read again now and then.
  const [base, setBase] = useState(rule?.revision ?? 0)
  const [name, setName] = useState(rule?.name ?? '')
  const [eventName, setEventName] = useState(rule?.event_name ?? startEvent)
  const [rows, setRows] = useState<Row[]>(() =>
    (rule?.conditions ?? []).map(rowOf),
  )
  const [wait, setWait] = useState(() => waitOf(rule?.wait_seconds ?? 0))
  const [unlessEvent, setUnlessEvent] = useState(rule?.unless_event ?? '')
  const [channelId, setChannelId] = useState(
    rule?.channel ? rule.channel_id : (channels[0]?.id ?? ''),
  )
  // The message as last saved here. A refetch of the rule must not reach into the form.
  const [stored, setStored] = useState(() => ({
    channelId: rule?.channel_id,
    message: rule?.message,
  }))
  // A message that came along from another channel, until it is saved.
  const [carried, setCarried] = useState<typeof stored | null>(null)
  const startMessageOf = (id: string) =>
    [carried, stored].find((one) => one?.channelId === id)?.message
  const [message, setMessage] = useState<Message>(
    startMessageOf(channelId) ?? {},
  )
  const [retryHours, setRetryHours] = useState<number[] | string>(
    rule?.retry_hours ?? [],
  )
  const [transactional, setTransactional] = useState(
    rule?.transactional ?? false,
  )
  const hasKinds = useTransactionalOn()
  const showsKind = hasKinds || (rule?.transactional ?? false)
  const channel = channels.find((item) => item.id === channelId)
  const kind = kinds.find((item) => item.kind === channel?.kind)

  const body: Body = {
    name,
    event_name: eventName,
    conditions: rows.map(conditionOf),
    wait_seconds: waitSecondsOf(wait.amount, wait.unit),
    unless_event: unlessEvent.trim() === '' ? null : unlessEvent,
    channel_id: channelId,
    message,
    // Nothing to keep for a channel that never says it, and no input to clear it with.
    retry_hours: kind?.saysNotNow ? retryHours : [],
    ...(transactional || showsKind ? { transactional } : {}),
  }
  const current = fingerprint(body)
  const [saved, setSaved] = useState(current)
  const dirty = current !== saved

  const templates = useQuery({
    ...templatesQuery(productId, channelId),
    enabled: channelId !== '' && kind?.templates === true,
  })
  const template = templates.data
    ? templateOf(templates.data.templates, message)
    : null
  const [problem, setProblem] = useState<{
    name: string
    message: string
  } | null>(null)
  const preview = usePreview(productId, eventName, channelId, message)

  const save = useMutation({
    // `revision` comes with the call, so "Keep mine" cannot send an older one.
    mutationFn: ({ sent, revision }: { sent: Body; revision: number }) =>
      rule
        ? unwrap(
            api.products[':id'].rules[':ruleId'].$patch({
              param: { id: productId, ruleId: rule.id },
              json: { ...sent, revision },
            }),
          )
        : unwrap(
            api.products[':id'].rules.$post({
              param: { id: productId },
              json: { transactional: false, ...sent, enabled: false },
            }),
          ),
    onSuccess: async (data, { sent }) => {
      keepRule(data.rule)
      // What was typed while it was saving is still unsaved.
      flushSync(() => {
        setSaved(fingerprint(sent))
        setBase(data.rule.revision)
        setStored({ channelId: sent.channel_id, message: sent.message })
        setCarried(null)
      })
      toast(rule ? 'Saved' : 'Rule created')
      if (!rule) onCreated(data.rule)
      await queryClient.invalidateQueries({ queryKey: rulesKey(productId) })
    },
  })

  // Someone else changed the rule and nothing was typed here: show theirs.
  const outdated =
    rule !== null && !dirty && !save.isPending && rule.revision > base
  useEffect(() => {
    if (outdated) onReload()
  }, [outdated, onReload])

  const fieldError = (field: string) =>
    problem?.name === field ? problem.message : errorFor(save.error, field)
  const loaded = preview.data as PreviewData | undefined
  // A field only the picker fills is noise here while it is empty.
  const previewData = loaded && {
    ...loaded,
    fields:
      loaded.fields?.filter(
        (field) =>
          field.value?.length ||
          !kind?.messageFields.find((item) => item.key === field.key)
            ?.pickerOnly,
      ) ?? null,
  }
  const trimmedEvent = eventName.trim()
  const trimmedUnless = unlessEvent.trim()
  const waitSeconds = body.wait_seconds
  const waitSummary =
    typeof waitSeconds === 'number' && waitSeconds >= 0
      ? waitLabel(waitSeconds)
      : 'after a wait'
  const previewProps = Object.keys(previewData?.event?.properties ?? {})
  const previewTraits = Object.keys(previewData?.user?.traits ?? {})
  const conditionPaths = [
    ...previewProps.map((key) => `properties.${key}`),
    ...previewTraits.map((key) => `traits.${key}`),
  ]

  return (
    <>
      <UnsavedGuard dirty={dirty} />
      {rule ? (
        <OnOff
          productId={productId}
          rule={rule}
          dirty={dirty}
          onSwitched={(from, to) =>
            setBase((current) => (current === from ? to : current))
          }
        />
      ) : null}
      {save.data?.warning ? (
        <Callout tone="warn" role="status">
          {save.data.warning}
        </Callout>
      ) : null}
      <form
        ref={form}
        noValidate
        className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_25rem] xl:items-start"
        onChange={(event) => {
          if (!kind) return
          const form = event.currentTarget
          setProblem(null)
          setMessage((last) => readMessage(form, kind.messageFields, last))
        }}
        onSubmit={async (event) => {
          event.preventDefault()
          const whole = kind
            ? readMessage(event.currentTarget, kind.messageFields, message)
            : {}
          const found = kind
            ? messageProblem(
                templates.data,
                kind.messageFields,
                whole,
                rule?.enabled ?? false,
                transactional,
              )
            : null
          setProblem(found)
          if (found) return
          // Saved on a rule that is on, it counts at once: the same question as turning it on.
          if (
            hasKinds &&
            rule?.enabled &&
            transactional &&
            !rule.transactional &&
            !(await confirm({
              title: `Save "${rule.name}"?`,
              body: transactionalSentence(1),
              confirm: 'Save',
            }))
          ) {
            return
          }
          save.mutate({ sent: { ...body, message: whole }, revision: base })
        }}
      >
        {/* A new rule's page is replaced once it is saved, so nothing may be typed meanwhile. */}
        <fieldset
          disabled={!rule && save.isPending}
          className={`${cardLook} min-w-0 p-4 sm:p-6`}
        >
          <legend className="sr-only">Rule</legend>
          {conditionPaths.length > 0 ? (
            <datalist id="rule-condition-paths">
              {conditionPaths.map((path) => (
                <option key={path} value={path} />
              ))}
            </datalist>
          ) : null}

          <div className="divide-y divide-line">
            <section className="space-y-4 pb-6">
              <h2 className="font-semibold">1. Basics</h2>
              <div>
                <label htmlFor="field-name" className={labelLook}>
                  Name
                </label>
                <input
                  id="field-name"
                  value={name}
                  placeholder="Welcome message"
                  onChange={(event) => setName(event.target.value)}
                  aria-invalid={fieldError('name') ? true : undefined}
                  className={inputLook}
                />
                <p className="mt-1 text-xs text-muted">
                  A short label shown on {ruleList.name} and Messages.
                </p>
                <ErrorLine message={fieldError('name')} />
              </div>
            </section>

            <TriggerFields
              eventName={eventName}
              onEventName={setEventName}
              rows={rows}
              onRows={setRows}
              seenEvents={seenEvents}
              hasSuggestions={conditionPaths.length > 0}
              fieldError={fieldError}
            />
            <TimingFields
              waitAmount={wait.amount}
              waitUnit={wait.unit}
              onWait={(amount: string, unit: WaitUnit) =>
                setWait({ amount, unit })
              }
              waitIsZero={waitSeconds === 0}
              unlessEvent={unlessEvent}
              onUnlessEvent={setUnlessEvent}
              seenEvents={seenEvents}
              fieldError={fieldError}
            />

            <section className="space-y-5 pt-6">
              <h2 className="font-semibold">4. Channel & message</h2>
              <div>
                <label htmlFor="field-channel_id" className={labelLook}>
                  Send through
                </label>
                <select
                  id="field-channel_id"
                  value={channelId}
                  onChange={(event) => {
                    const next = event.target.value
                    const nextKind = kinds.find(
                      (item) =>
                        item.kind ===
                        channels.find((one) => one.id === next)?.kind,
                    )
                    const keeps = takesMessageOf(kind, nextKind)
                    setCarried(keeps ? { channelId: next, message } : null)
                    setChannelId(next)
                    if (!keeps) {
                      setMessage(
                        (stored.channelId === next && stored.message) || {},
                      )
                    }
                  }}
                  aria-invalid={fieldError('channel_id') ? true : undefined}
                  className={inputLook}
                >
                  {channelId === '' ? (
                    <option value="">Choose a channel</option>
                  ) : null}
                  {channels.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} ({item.kind_label})
                    </option>
                  ))}
                </select>
                <ChannelNote
                  productId={productId}
                  removed={rule != null && !rule.channel}
                  none={channels.length === 0}
                  broken={channel?.status === 'error'}
                />
                {kind?.recipientTrait ? (
                  <p className="mt-1 text-xs text-muted">
                    Sends to each user's{' '}
                    <code className="font-mono">{kind.recipientTrait}</code>{' '}
                    trait. A user without one is skipped.
                  </p>
                ) : null}
                <ErrorLine message={fieldError('channel_id')} />
              </div>
              {kind ? (
                <div className="space-y-4">
                  <h3 className="font-medium">Message</h3>
                  <MessageEditor
                    key={channelId}
                    productId={productId}
                    channelId={channelId}
                    fields={kind.messageFields}
                    hasTemplates={kind.templates === true}
                    message={message}
                    startMessage={startMessageOf(channelId)}
                    errorFor={fieldError}
                    onChange={setMessage}
                  />
                  {kind.saysNotNow ? (
                    <RetryHoursInput
                      hours={rule?.retry_hours ?? []}
                      onChange={setRetryHours}
                      error={fieldError('retry_hours')}
                    />
                  ) : null}
                  {showsKind ? (
                    <MessageKindInput
                      transactional={transactional}
                      onChange={setTransactional}
                      error={fieldError('transactional')}
                    />
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>

          <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-line pt-5">
            <Button
              type="submit"
              variant={rule && !rule.enabled && !dirty ? 'quiet' : 'primary'}
              disabled={save.isPending}
            >
              {save.isPending
                ? 'Saving…'
                : !rule
                  ? 'Create rule'
                  : rule.enabled
                    ? 'Save and apply now'
                    : 'Save'}
            </Button>
            <ButtonLink to={ruleList.path}>
              {rule ? `Back to ${ruleList.name}` : 'Cancel'}
            </ButtonLink>
            {rule ? null : (
              <span className="text-xs text-muted">
                A new rule is off. You turn it on next.
              </span>
            )}
          </div>
          <EditConflict
            what="rule"
            error={save.error}
            onLoad={async () => {
              await readAgain(rulesQuery(productId))
              onReload()
            }}
            onKeep={(revision) => {
              flushSync(() => setBase(revision))
              form.current?.requestSubmit()
            }}
          />
          {conflictOf(save.error) ? null : (
            <ErrorLine message={errorFor(save.error, null)} />
          )}
        </fieldset>

        <div className="space-y-4 xl:sticky xl:top-20">
          <div className="rounded-lg border border-line bg-card px-4 py-3">
            <p className="mb-1 text-xs font-medium text-muted">Live summary</p>
            <p className="[overflow-wrap:anywhere]">
              When{' '}
              <span className="font-mono font-medium">
                {trimmedEvent || 'an event'}
              </span>{' '}
              arrives, {conditionSummary(rows.length)}, send through{' '}
              <span className="font-medium">
                {channel?.name ?? 'a channel'}
              </span>{' '}
              <span className="font-medium">{waitSummary}</span>
              {trimmedUnless ? (
                <>
                  , unless{' '}
                  <span className="font-mono font-medium">{trimmedUnless}</span>{' '}
                  happens first
                </>
              ) : null}
              .
            </p>
          </div>

          {kind ? (
            <>
              <div className="rounded-lg border border-dashed border-line-strong bg-card px-4 py-3">
                <h2 className="mb-2 font-semibold">Preview</h2>
                {trimmedEvent === '' && !template ? (
                  <p className="text-sm text-muted">
                    Enter the event name to see a preview.
                  </p>
                ) : preview.isError ? (
                  <ErrorLine message={preview.error.message} />
                ) : (
                  <Preview
                    data={trimmedEvent === '' ? undefined : previewData}
                    template={template}
                    message={message}
                  />
                )}
              </div>
              <VariableList properties={previewProps} traits={previewTraits} />
            </>
          ) : null}
        </div>
      </form>
    </>
  )
}
