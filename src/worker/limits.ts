/** Every limit from the plan, in one place. Later issues import these instead of writing the numbers again. */
export const limits = {
  requestBodyBytes: 32 * 1024,
  /** `/v1/unsubscribe` and `/v1/resubscribe`: a batch of addresses is larger than one event. */
  addressBatch: { items: 1000, bodyBytes: 256 * 1024 },
  /** `/v1/track/batch`: each event is at most `requestBodyBytes`. A queue takes `queueBytes` in one call. */
  eventBatch: { items: 100, bodyBytes: 1024 * 1024, queueBytes: 240 * 1024 },
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000,
  productName: { min: 1, max: 100 },
  /** How long a product waits for the account it was offered to (`services/product-moves.ts`). */
  productMoveMs: 7 * 24 * 60 * 60 * 1000,
  writeKeyName: { min: 1, max: 100 },
  writeKeyCacheMs: 60_000,
  queueMessageBytes: 128 * 1024,
  eventName: { min: 1, max: 100 },
  userId: { min: 1, max: 200 },
  eventId: { min: 1, max: 200 },
  activeWriteKeysPerProduct: 5,
  agentKeyName: { min: 1, max: 100 },
  activeAgentKeysPerProduct: 10,
  /** How often `agent_keys.last_used_at` is written. */
  agentKeySeenEveryMs: 60_000,
  /**
   * A browser sign-in of an agent ends after this long without a call to
   * `/oauth/token`. Its access token lives an hour, so an agent in use comes
   * back every hour.
   */
  agentSignInMs: 30 * 24 * 60 * 60 * 1000,
  /** One request to `/mcp`, and the rows one tool returns at most. */
  mcpBodyBytes: 256 * 1024,
  mcpRowsPerPage: 50,
  /** One value of a list row (properties, a message) an agent gets without asking for it. */
  mcpListValueChars: 2000,
  /** How long a person has to approve what an agent asked for, and how many may wait at once. */
  approvalTtlMs: 24 * 60 * 60 * 1000,
  pendingApprovalsPerProduct: 50,
  /** An agent's own id for a create call. */
  requestId: { min: 1, max: 200 },
  channelsPerProduct: 20,
  channelName: { min: 1, max: 100 },
  /** One text value of a channel's config or message. */
  channelFieldChars: 4000,
  /** Values in one `list` field. */
  channelListItems: 50,
  /** One page of a provider's list (templates, an account's numbers), and the pages read before it is cut. */
  templatesPerPage: 100,
  templatePages: 10,
  /** The category of a template, read before a send: how long that may take, and how long and how many are remembered. */
  templateCategory: { timeoutMs: 3000, keptMs: 10 * 60_000, kept: 1000 },
  /** A provider's callback request; Meta sends up to 3 MB. */
  callbackBodyBytes: 3 * 1024 * 1024,
  /** A signed callback whose own time is further from ours than this is refused, so a copied one is of no use later. */
  callbackAgeMs: 5 * 60_000,
  /** Receipts in one queue message. */
  receiptsPerMessage: 50,
  /** A receipt waits this long, so the send it is about has stored its id. */
  receiptDelaySeconds: 10,
  /** How often `channels.last_callback_at` is written. */
  callbackSeenEveryMs: 60_000,
  rulesPerProduct: 100,
  ruleName: { min: 1, max: 100 },
  conditionsPerRule: 10,
  waitSeconds: { min: 0, max: 30 * 24 * 60 * 60 },
  flowsPerProduct: 50,
  flowName: { min: 1, max: 100 },
  stepId: { min: 1, max: 50 },
  stepsPerFlow: 20,
  /** Conditions inside conditions. */
  conditionLevelsPerFlow: 3,
  exitEventsPerFlow: 5,
  /** How long someone who entered a flow may be kept from entering again. A run is kept for `minRetentionDays`, a day longer. */
  noReentrySeconds: { min: 60, max: 30 * 24 * 60 * 60 },
  /** Of a hundred people, how many a flow may hold out (`flows/holdout.ts`), and the days its goal may take. */
  holdoutPercent: { min: 1, max: 50 },
  goalDays: { min: 1, max: 30 },
  /** The path of a flow's key, and a value of it. A longer value counts as none. */
  flowKeyChars: 200,
  flowKeyValueChars: 200,
  /** How many of the latest events of a name the check looks at for the key, and how far back. */
  flowKeyEvents: 100,
  flowKeyDays: 7,
  /** What the People view of a flow counts back. An event, and its run, is kept at least this long. */
  flowPeopleDays: 30,
  /** All waits on one path through a flow. An event is kept for `minRetentionDays`, a day longer. */
  pathWaitSeconds: 30 * 24 * 60 * 60,
  /** `flows.draft` as JSON. */
  flowDraftBytes: 256 * 1024,
  /** A flow's step or message this late, because flows were switched off or the cron stood still, is given up. */
  flowLateMs: 24 * 60 * 60 * 1000,
  eventAgeThatMayStartRuleMs: 24 * 60 * 60 * 1000,
  sendTimeoutMs: 10_000,
  /**
   * Messages of one `catalyst-sends` batch that go out side by side. A Worker
   * may have 6 connections waiting for an answer; a seventh waits its turn while
   * its send timeout runs. So stay under 6, with one left for the database.
   */
  sendsAtOnce: 5,
  retryDelaysMs: [
    60_000,
    5 * 60_000,
    30 * 60_000,
    2 * 60 * 60_000,
    6 * 60 * 60_000,
  ],
  /** Attempts a delivery gets: the first and one after each step of `retryDelaysMs`. */
  sendAttempts: 6,
  /** The slow ladder of one message, for "not now for this person": hours after its first try. */
  retryHours: { max: 72, steps: 10 },
  /** The shortest allowed hours of a message (`send-hours.ts`). */
  sendHoursMinutes: 60,
  /** The longest path of the trait that holds a person's time zone. */
  zoneTraitChars: 200,
  /**
   * The cap on messages per person (`message-cap.ts`). A message is kept for
   * `minRetentionDays`, a day longer than the longest cap looks back.
   */
  messageCap: { messages: { min: 1, max: 100 }, days: { min: 1, max: 30 } },
  /**
   * The pace of a channel (`pipeline/pace.ts`): what it may be set to, how long
   * a message waits for it at most, and how many due messages one statement of
   * the cron puts in the line and one tick does at most.
   */
  pace: {
    perMinute: { min: 1, max: 1000 },
    perDay: { min: 1, max: 1_000_000 },
    waitMs: 72 * 60 * 60 * 1000,
    linePage: 1000,
    linePerTick: 20_000,
  },
  /**
   * Message events (`pipeline/message-events.ts`): one page is claimed for
   * `leaseMs` and posted `atOnce` at a time. A failed one is tried again after
   * each delay, then given up.
   */
  messageEvents: {
    /** How long each can be listed again, and how many a call lists at most. */
    keptDays: 7,
    listPage: 100,
    page: 20,
    atOnce: 5,
    leaseMs: 5 * 60_000,
    retryDelaysMs: [
      60_000,
      5 * 60_000,
      30 * 60_000,
      2 * 60 * 60_000,
      6 * 60 * 60_000,
      12 * 60 * 60_000,
      24 * 60 * 60_000,
    ],
  },
  /** `deliveries.rendered`, the message as sent. */
  renderedBytes: 4 * 1024,
  /** `events.outcomes`, what an event did, and one value in it. */
  outcomesBytes: 4 * 1024,
  outcomeValueChars: 100,
  /** One page of the Messages screen. */
  deliveriesPerPage: 50,
  /** One page of the People screen, and of one person's timeline. */
  peoplePerPage: 50,
  timelinePerPage: 50,
  /** One page of "Recent changes" on the Agents screen. */
  changesPerPage: 50,
  /** Before a rule is turned on: the days its event is counted over, and the latest events its conditions are tried on. */
  reachDays: 7,
  reachEvents: 500,
  /** Home, "Needs attention" (`src/worker/status.ts`). */
  attention: {
    /** A live rule whose event has not arrived for this long. */
    silentMs: 7 * 24 * 60 * 60 * 1000,
    /** Of at least `messages` in `windowMs`, more than `share` skipped or failed for one reason. */
    windowMs: 24 * 60 * 60 * 1000,
    messages: 20,
    share: 0.1,
  },
  /** The totals on Home. */
  totalsMs: 7 * 24 * 60 * 60 * 1000,
  latestMessages: 5,
  leaseQueuedMs: 10 * 60_000,
  leaseSendingMs: 2 * 60_000,
  dueRowsPerTick: 1000,
  /** One claim of due rows: one `UPDATE … RETURNING` and one `sendBatch`. */
  dueRowsPerPage: 100,
  /** Used when `EVENT_RETENTION_DAYS` / `DELIVERY_RETENTION_DAYS` is missing or not a number. */
  eventRetentionDays: 90,
  deliveryRetentionDays: 180,
  /** The smallest retention: one day over the longest wait, so an event outlives every delivery it starts. */
  minRetentionDays: 31,
  /** The properties and traits a product may list as sensitive (`sensitive.ts`), and the longest path of one. */
  sensitiveKeys: { items: 50, chars: 200 },
  /** The hour of the nightly prune, UTC: the cron `0 3 * * *` in `wrangler.jsonc`. */
  pruneHourUtc: 3,
  /**
   * Merging two user ids (`services/merge-people.ts`). Up to `eventsInCall`
   * events move within the call, in at most `pagesInCall` statements; the rest
   * goes on through the queue, and the cron takes up one that stood still for
   * `leaseMs`.
   */
  merge: {
    eventsInCall: 10_000,
    pageRows: 1000,
    pagesInCall: 60,
    pagesPerMessage: 20,
    leaseMs: 60_000,
    perTick: 100,
  },
  /** One `DELETE` of the nightly prune. */
  pruneBatchRows: 1000,
  /** Rows one prune run removes from one table; the next night carries on. */
  pruneRowsPerTable: 100_000,
} as const

/** Every quick and every slow retry: a message ends at most this long after its first try. */
export const retriesMs =
  limits.retryDelaysMs.reduce((sum, delay) => sum + delay, 0) +
  limits.retryHours.max * 60 * 60 * 1000

function retentionDays(raw: string | undefined, fallback: number): number {
  const text = raw?.trim() ?? ''
  const days = Number(text)
  if (text === '' || !Number.isFinite(days)) return fallback
  return Math.max(limits.minRetentionDays, Math.floor(days))
}

/** The two retention vars of `wrangler.jsonc`, in days, as the prune and the Settings screen use them. */
export function retention(env: {
  EVENT_RETENTION_DAYS?: string
  DELIVERY_RETENTION_DAYS?: string
}): { eventDays: number; deliveryDays: number } {
  return {
    eventDays: retentionDays(
      env.EVENT_RETENTION_DAYS,
      limits.eventRetentionDays,
    ),
    deliveryDays: retentionDays(
      env.DELIVERY_RETENTION_DAYS,
      limits.deliveryRetentionDays,
    ),
  }
}

/** For how long one product keeps its rows: its own days, never more than the deployment's. */
export function productRetention(
  env: Parameters<typeof retention>[0],
  own: { eventDays: number | null; messageDays: number | null },
): { eventDays: number; deliveryDays: number } {
  const { eventDays, deliveryDays } = retention(env)
  const days = (wanted: number | null, most: number) =>
    wanted === null
      ? most
      : Math.min(most, Math.max(limits.minRetentionDays, wanted))
  return {
    eventDays: days(own.eventDays, eventDays),
    deliveryDays: days(own.messageDays, deliveryDays),
  }
}
