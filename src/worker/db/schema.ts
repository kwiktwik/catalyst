import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
})

export const accounts = sqliteTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    /** Lower case. Verified by the login provider. */
    email: text('email').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [uniqueIndex('accounts_email_unique').on(table.email)],
)

/** Who an account is at a login provider (`src/worker/auth/providers`). One account may have several. */
export const identities = sqliteTable(
  'identities',
  {
    /** The provider's `id`, e.g. `kwiktwik`. */
    provider: text('provider').notNull(),
    /** The person's stable id at that provider. */
    subject: text('subject').notNull(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.provider, table.subject] }),
    index('identities_account_id').on(table.accountId),
  ],
)

export const sessions = sqliteTable(
  'sessions',
  {
    /** SHA-256 (hex) of the cookie token. The token itself is never stored. */
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id),
    expiresAt: integer('expires_at', { mode: 'number' }).notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [index('sessions_account_id').on(table.accountId)],
)

export const products = sqliteTable(
  'products',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id')
      .notNull()
      .references(() => accounts.id),
    name: text('name').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    deletedAt: integer('deleted_at', { mode: 'number' }),
    /** JSON array of the properties and traits that show as dots (`sensitive.ts`). `null`: none. */
    sensitiveKeys: text('sensitive_keys'),
    /** For how many days it keeps its events and its messages (`retention` in `limits.ts`). `null`: as long as the deployment does. */
    eventDays: integer('event_days', { mode: 'number' }),
    messageDays: integer('message_days', { mode: 'number' }),
  },
  (table) => [index('products_account_id').on(table.accountId)],
)

/**
 * A product its owner wants to give to another account, until that one accepts
 * (`services/product-moves.ts`). The row goes with the answer, so one that is
 * here and not past `expires_at` waits. No foreign keys, as in `agent_keys`.
 */
export const productMoves = sqliteTable(
  'product_moves',
  {
    /** `mov_` + UUID. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    /** The `accounts.id` it is offered to. */
    toAccountId: text('to_account_id').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    // One waiting move per product.
    uniqueIndex('product_moves_product').on(table.productId),
    // What waits for an account, on its Products screen.
    index('product_moves_to').on(table.toAccountId),
  ],
)

export const writeKeyScopes = ['full', 'ingest'] as const

export type WriteKeyScope = (typeof writeKeyScopes)[number]

export const writeKeys = sqliteTable(
  'write_keys',
  {
    id: text('id').primaryKey(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    name: text('name').notNull(),
    /** SHA-256 (hex) of the key. The key itself is never stored. */
    keyHash: text('key_hash').notNull(),
    last4: text('last4').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    revokedAt: integer('revoked_at', { mode: 'number' }),
    /** `ingest` cannot delete or resubscribe a person. Keys from before the column are `full`. */
    scope: text('scope', { enum: writeKeyScopes }).notNull().default('full'),
  },
  (table) => [
    uniqueIndex('write_keys_key_hash_unique').on(table.keyHash),
    index('write_keys_product_id').on(table.productId),
  ],
)

export const agentAccess = ['read', 'build'] as const

export type AgentAccess = (typeof agentAccess)[number]

/**
 * What a person gives to a coding agent for `/mcp`: a key, or a browser sign-in. `product_id` has no
 * foreign key, as in every table added since the redesign: a Worker that does
 * not know the table yet must still be able to remove a product. The nightly
 * prune removes the rows whose product is gone.
 */
export const agentKeys = sqliteTable(
  'agent_keys',
  {
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    name: text('name').notNull(),
    /** SHA-256 (hex) of the key. The key itself is never stored. */
    keyHash: text('key_hash').notNull(),
    last4: text('last4').notNull(),
    /** `read` looks only. `build` may also set things up, and ask a person for the rest. */
    access: text('access', { enum: agentAccess }).notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    /** Written at most once a minute. */
    lastUsedAt: integer('last_used_at', { mode: 'number' }),
    revokedAt: integer('revoked_at', { mode: 'number' }),
    /**
     * Only for an agent that signed in with the browser: the OAuth client it is
     * (docs/MCP.md, "Browser sign-in"). Such a row has no key, so its `key_hash`
     * is no hash and its `last4` is empty.
     */
    clientId: text('client_id'),
    /** Only for a sign-in: it ends then, unless the agent comes back before. */
    expiresAt: integer('expires_at', { mode: 'number' }),
  },
  (table) => [
    uniqueIndex('agent_keys_key_hash_unique').on(table.keyHash),
    index('agent_keys_product_id').on(table.productId),
  ],
)

export const events = sqliteTable(
  'events',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    /** The caller's own id, or a UUID when the call sent none. Unique per product. */
    eventId: text('event_id').notNull(),
    name: text('name').notNull(),
    userId: text('user_id').notNull(),
    /** Never after `received_at`: missing or future times are stored as `received_at`. */
    occurredAt: integer('occurred_at', { mode: 'number' }).notNull(),
    receivedAt: integer('received_at', { mode: 'number' }).notNull(),
    /** JSON object. */
    properties: text('properties').notNull(),
    /** JSON array: what the event did, per rule (`pipeline/outcomes.ts`). `null`: not recorded. */
    outcomes: text('outcomes'),
    /** Sent from Home to try things out, not by the customer's app. It starts no rule. */
    sample: integer('sample', { mode: 'boolean' }).notNull().default(false),
    /**
     * When flows were decided for this event (`pipeline/flow-events.ts`).
     * `null`: not yet, and it still may start one. The default closes the
     * events of a Worker that knows no flows: a replay of one starts nothing.
     */
    flowsDecidedAt: integer('flows_decided_at', { mode: 'number' }).default(0),
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.eventId] }),
    index('events_product_received').on(table.productId, table.receivedAt),
    // The latest events of one name (`rule-check.ts`).
    index('events_product_name_received').on(
      table.productId,
      table.name,
      table.receivedAt,
    ),
    index('events_product_user_name_occurred').on(
      table.productId,
      table.userId,
      table.name,
      table.occurredAt,
    ),
  ],
)

export const eventNames = sqliteTable(
  'event_names',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    name: text('name').notNull(),
    /** The smallest and largest `received_at` stored for this name, so a replay changes neither. */
    firstSeenAt: integer('first_seen_at', { mode: 'number' }).notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'number' }).notNull(),
    /** Only sample events had this name so far. The first real one clears it, and both times are then its own. */
    sample: integer('sample', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => [primaryKey({ columns: [table.productId, table.name] })],
)

export const profiles = sqliteTable(
  'profiles',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    userId: text('user_id').notNull(),
    /** JSON object, merged key by key; `null` removes a key. */
    traits: text('traits').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.userId] }),
    // The People screen, last updated first.
    index('profiles_product_updated').on(
      table.productId,
      table.updatedAt,
      table.userId,
    ),
  ],
)

/**
 * One row for each user id that was merged into another person
 * (`src/worker/merges.ts`). It stays for good, also when the person is deleted:
 * whatever still comes in for the old id is theirs. No foreign key, as in
 * `agent_keys`.
 */
export const userMerges = sqliteTable(
  'user_merges',
  {
    /** `mrg_` + UUID. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    /** The old id. */
    userId: text('user_id').notNull(),
    /** The id the person has now, never itself an old one: a later merge of that id moves this along. */
    intoUserId: text('into_user_id').notNull(),
    /** When it became part of the person it is part of now. */
    mergedAt: integer('merged_at', { mode: 'number' }).notNull(),
    /** `null` while events and messages still have the old id. */
    finishedAt: integer('finished_at', { mode: 'number' }),
    /** While it is not finished: past it, the cron sends another `merge` message. */
    leaseUntil: integer('lease_until', { mode: 'number' }),
  },
  (table) => [
    uniqueIndex('user_merges_product_user').on(table.productId, table.userId),
    // The old ids of a person, and those still being moved.
    index('user_merges_product_into').on(
      table.productId,
      table.intoUserId,
      table.finishedAt,
    ),
    // The cron.
    index('user_merges_unfinished')
      .on(table.leaseUntil)
      .where(sql`finished_at IS NULL`),
  ],
)

export const channels = sqliteTable(
  'channels',
  {
    /** `ch_` + UUID. */
    id: text('id').primaryKey(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    /** The adapter's `kind`, looked up in the channel registry. */
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    /** JSON object: the config fields that are not `secret`. */
    configPublic: text('config_public').notNull(),
    /** The whole config, AES-256-GCM: `v1.<iv>.<ciphertext>`, with the channel id as additional data. */
    configEnc: text('config_enc').notNull(),
    /** `ok` or `error`. */
    status: text('status', { enum: ['ok', 'error'] }).notNull(),
    statusReason: text('status_reason'),
    /** The last signed callback from the provider, to the minute. `null`: none yet. */
    lastCallbackAt: integer('last_callback_at', { mode: 'number' }),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    deletedAt: integer('deleted_at', { mode: 'number' }),
    /** Goes up by one with every edit, not when a send changes `status`. */
    revision: integer('revision', { mode: 'number' }).notNull().default(1),
    /** Its pace (`pipeline/pace.ts`): at most so many tries in one minute of the clock, and in 24 hours. `null`: no such limit. */
    pacePerMinute: integer('pace_per_minute', { mode: 'number' }),
    pacePerDay: integer('pace_per_day', { mode: 'number' }),
  },
  (table) => [
    index('channels_product_id').on(table.productId),
    // The cron asks every minute whether any channel has a pace.
    index('channels_paced')
      .on(table.id)
      .where(sql`pace_per_minute IS NOT NULL OR pace_per_day IS NOT NULL`),
  ],
)

/**
 * How many tries a channel with a pace made: per minute (`span` 60000) and per
 * ten minutes (`span` 600000), by the start of that time (`pipeline/pace.ts`).
 * No foreign key, as in `agent_keys`.
 */
export const channelTries = sqliteTable(
  'channel_tries',
  {
    productId: text('product_id').notNull(),
    channelId: text('channel_id').notNull(),
    span: integer('span', { mode: 'number' }).notNull(),
    start: integer('start', { mode: 'number' }).notNull(),
    tries: integer('tries', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.productId, table.channelId, table.span, table.start],
    }),
  ],
)

export const rules = sqliteTable(
  'rules',
  {
    /** `rule_` + UUID. */
    id: text('id').primaryKey(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    name: text('name').notNull(),
    /** The event that starts the rule. */
    eventName: text('event_name').notNull(),
    /** JSON array of `{ path, op, value? }`, all must hold (`pipeline/match.ts`). */
    conditions: text('conditions').notNull(),
    /** Seconds from the event to the send, 0 to 30 days. Fixed in a delivery's `due_at` when it is made. */
    waitSeconds: integer('wait_seconds', { mode: 'number' })
      .notNull()
      .default(0),
    /** An event name: a later one from the same user skips the delivery (`unless_event_happened`), read at send time. */
    unlessEvent: text('unless_event'),
    channelId: text('channel_id')
      .notNull()
      .references(() => channels.id),
    /** JSON object, shaped by the channel kind's `messageFields`. Templates are rendered at send time. */
    message: text('message').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    /** When a person last ran Test on the rule as it is now. An edit clears it. */
    testedAt: integer('tested_at', { mode: 'number' }),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    deletedAt: integer('deleted_at', { mode: 'number' }),
    /** Goes up by one with every edit, also on and off. Test does not change it. */
    revision: integer('revision', { mode: 'number' }).notNull().default(1),
    /** An agent's own id for the call that made the rule: the same one again makes no second rule. */
    requestId: text('request_id'),
    /**
     * When a flow took the rule over (docs/FLOWS.md, "A rule becomes a flow").
     * It then starts nothing, and is in no list. `enabled` stays true while its
     * waiting messages may still go out.
     */
    retiredAt: integer('retired_at', { mode: 'number' }),
    /** JSON array of hours (`retry-hours.ts`): when to try again after the provider said "not now for this person". `null`: never. */
    retryHours: text('retry_hours'),
    /** Only an unsubscribe from everything stops its message (`suppressions.ts`). */
    transactional: integer('transactional', { mode: 'boolean' })
      .notNull()
      .default(false),
    /** Its messages are held since then (`pipeline/pause.ts`). Only while it is on. */
    pausedAt: integer('paused_at', { mode: 'number' }),
  },
  (table) => [
    index('rules_product_event').on(table.productId, table.eventName),
    uniqueIndex('rules_product_request')
      .on(table.productId, table.requestId)
      .where(sql`request_id IS NOT NULL`),
  ],
)

export const flowStatuses = ['draft', 'on', 'finishing', 'off'] as const

/**
 * Flows (docs/FLOWS.md): a trigger, nested steps and exit events. Like every
 * table added since the redesign, the four flow tables have no foreign keys
 * (see `agent_keys`).
 */
export const flows = sqliteTable(
  'flows',
  {
    /** `flow_` + UUID. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    name: text('name').notNull(),
    status: text('status', { enum: flowStatuses }).notNull(),
    /** JSON object, the definition being edited (`flows/definition.ts`). It may have gaps. */
    draft: text('draft').notNull(),
    /** Goes up by one with every edit, a new name included. Test does not change it. */
    draftRevision: integer('draft_revision', { mode: 'number' })
      .notNull()
      .default(1),
    /** The `flow_versions.id` new people enter. `null` until the first publish. */
    liveVersionId: text('live_version_id'),
    /** The rule this flow was converted from. */
    sourceRuleId: text('source_rule_id'),
    /** When Test was last run on the draft as it is now. An edit of the draft clears it. */
    testedAt: integer('tested_at', { mode: 'number' }),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    deletedAt: integer('deleted_at', { mode: 'number' }),
    /**
     * The live version of a flow that took over from a rule; `live_version_id`
     * is then `null`. A Worker from before this column starts the rule again
     * after a rollback, and finds here no version it could start as well.
     */
    convertedVersionId: text('converted_version_id'),
    /** An agent's own id for the call that made the flow, as in `rules`. */
    requestId: text('request_id'),
    /** As `rules.paused_at`. Only while it is on or finishing; its retired rule has the same. */
    pausedAt: integer('paused_at', { mode: 'number' }),
  },
  (table) => [
    index('flows_product_id').on(table.productId),
    uniqueIndex('flows_product_request')
      .on(table.productId, table.requestId)
      .where(sql`request_id IS NOT NULL`),
    // One flow at a time takes over from a rule.
    uniqueIndex('flows_source_rule')
      .on(table.sourceRuleId)
      .where(sql`source_rule_id IS NOT NULL AND deleted_at IS NULL`),
  ],
)

/** One row per publish. Never changed afterwards: people inside finish on the version they entered. */
export const flowVersions = sqliteTable(
  'flow_versions',
  {
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    flowId: text('flow_id').notNull(),
    /** 1 for the first publish of the flow. */
    number: integer('number', { mode: 'number' }).notNull(),
    /** JSON object, a definition without gaps. */
    definition: text('definition').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('flow_versions_product_id').on(table.productId),
    uniqueIndex('flow_versions_flow_number').on(table.flowId, table.number),
  ],
)

export const flowEntries = ['once_at_a_time', 'every_time'] as const

export type FlowEntry = (typeof flowEntries)[number]

export const flowRunStatuses = ['active', 'finished', 'ended'] as const

/** One person in one flow. */
export const flowRuns = sqliteTable(
  'flow_runs',
  {
    /** From SHA-256(`flow_id:event_id`): one flow and one event make one run. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    flowId: text('flow_id').notNull(),
    versionId: text('version_id').notNull(),
    /** The event that started it. */
    eventId: text('event_id').notNull(),
    userId: text('user_id').notNull(),
    /** Copied from the version, for the unique index below. */
    entry: text('entry', { enum: flowEntries }).notNull(),
    /** `properties.order_id=17`, for a flow with a key (`flows/key.ts`); `''` without. */
    runKey: text('run_key').notNull().default(''),
    /** The wait the person is in. `null` before the first one and once the run is over. */
    stepId: text('step_id'),
    /** When a waiting run goes on. The cron never moves it, so it also says how late a run is. */
    dueAt: integer('due_at', { mode: 'number' }),
    /** Set while a `run` message is on its way; past it, the cron sends another. */
    leaseUntil: integer('lease_until', { mode: 'number' }),
    /** `finished` came to its end; `ended` was cut short, and `exit_reason` says why. */
    status: text('status', { enum: flowRunStatuses }).notNull(),
    exitReason: text('exit_reason'),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    /** A transactional message may come right after the wait, so the cron takes this one first. */
    transactional: integer('transactional', { mode: 'boolean' })
      .notNull()
      .default(false),
  },
  (table) => [
    // Of two events at the same moment only one starts a `once_at_a_time` run, with a key one per value.
    uniqueIndex('flow_runs_one_active')
      .on(table.flowId, table.userId, table.runKey)
      .where(sql`status = 'active' AND entry = 'once_at_a_time'`),
    // Deleting one user (`user-data.ts`) and the nightly prune.
    index('flow_runs_product_user').on(table.productId, table.userId),
    // The runs one event started (`flow-events.ts`), and the prune of events.
    index('flow_runs_product_event').on(table.productId, table.eventId),
    // The cron (`flow-runs.ts`).
    index('flow_runs_due').on(table.dueAt).where(sql`status = 'active'`),
    index('flow_runs_transactional_due')
      .on(table.dueAt)
      .where(sql`transactional = 1 AND status = 'active'`),
    // The people inside one flow.
    index('flow_runs_flow_active')
      .on(table.flowId)
      .where(sql`status = 'active'`),
    // Who passed which step lately (`services/flow-people.ts`). Partial, or D1
    // reads it for the people inside, too, and with them everyone who ever was.
    index('flow_runs_flow_over')
      .on(table.flowId, table.updatedAt)
      .where(sql`status IN ('finished', 'ended')`),
    // The nightly prune (`pipeline/prune.ts`).
    index('flow_runs_over_updated')
      .on(table.updatedAt)
      .where(sql`status IN ('finished', 'ended')`),
  ],
)

/** One row for each time a flow would have let a person in and held them out instead (`flows/holdout.ts`). */
export const flowHoldouts = sqliteTable(
  'flow_holdouts',
  {
    /** From SHA-256(`flow_id:event_id`), as a run has it. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    flowId: text('flow_id').notNull(),
    /** The event that would have started it. */
    eventId: text('event_id').notNull(),
    userId: text('user_id').notNull(),
    /** As `flow_runs.run_key`. */
    runKey: text('run_key').notNull().default(''),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    // The person's timeline, whether they were held out lately, and deleting them.
    index('flow_holdouts_product_user').on(table.productId, table.userId),
    // The counts of one flow (`services/flow-people.ts`).
    index('flow_holdouts_flow_created').on(table.flowId, table.createdAt),
    // The nightly prune (`pipeline/prune.ts`).
    index('flow_holdouts_created').on(table.createdAt),
  ],
)

/** The steps a run passed: when, and with what result. */
export const flowRunSteps = sqliteTable(
  'flow_run_steps',
  {
    runId: text('run_id').notNull(),
    stepId: text('step_id').notNull(),
    productId: text('product_id').notNull(),
    userId: text('user_id').notNull(),
    result: text('result').notNull(),
    /** What a condition found of messages and mediums, as JSON: one for each of its entries (`flows/walk.ts`). */
    found: text('found'),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.stepId] }),
    // Deleting one user (`user-data.ts`) and the nightly prune.
    index('flow_run_steps_product_user').on(table.productId, table.userId),
  ],
)

export const actorTypes = ['person', 'agent'] as const

export const changeActions = [
  'created',
  'edited',
  'turned_on',
  'turned_off',
  'deleted',
  'revoked',
  'unsubscribed',
  'resubscribed',
  /** A person, from a flow. */
  'removed',
  /** The address of a person, after it bounced. */
  'allowed',
  /** Another user id, into this person. */
  'merged',
  'paused',
  'resumed',
  /** A product, to another account: offered, taken back, refused, and moved. */
  'offered',
  'offer_cancelled',
  'offer_declined',
  'moved',
] as const

export const changeTargets = [
  'product',
  'rule',
  'flow',
  'channel',
  'write_key',
  'agent_key',
  'user',
] as const

/**
 * Who changed what, and when: one row per write by a person or an agent
 * (`src/worker/services/changes.ts`). It names what changed, never the values,
 * so no secret can be in it. No foreign keys, as in `agent_keys`.
 */
export const changes = sqliteTable(
  'changes',
  {
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    actorType: text('actor_type', { enum: actorTypes }).notNull(),
    /** An `accounts.id` or an `agent_keys.id`. */
    actorId: text('actor_id').notNull(),
    action: text('action', { enum: changeActions }).notNull(),
    targetType: text('target_type', { enum: changeTargets }).notNull(),
    /** `null` for a user: that id is only in `user_id`. */
    targetId: text('target_id'),
    /** The customer's user a write is about. Deleting the user clears it and `details`. */
    userId: text('user_id'),
    /** JSON object: `{ name?, fields?, medium?, asked_by? }`. */
    details: text('details'),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('changes_product_created').on(table.productId, table.createdAt),
    // The last change of one rule or channel.
    index('changes_product_target').on(table.productId, table.targetId),
    // Deleting one user (`user-data.ts`).
    index('changes_product_user')
      .on(table.productId, table.userId)
      .where(sql`user_id IS NOT NULL`),
    // The nightly prune.
    index('changes_created').on(table.createdAt),
  ],
)

/** What an agent may only ask for, by the name of its tool or of what the tool does. A person approves each one. */
export const approvalActions = [
  'revoke_write_key',
  'send_test_message',
  'remove_channel',
  'turn_on_rule',
  'update_rule',
  'delete_rule',
  'publish_flow',
  'delete_flow',
  'resubscribe_person',
  /** `resubscribe_person` with `bounced_address`: its own step, never part of a resubscribe. */
  'allow_address',
  'delete_person',
  'merge_people',
  'resume_rule',
  'resume_flow',
] as const

export type ApprovalAction = (typeof approvalActions)[number]

export const approvalStatuses = [
  'pending',
  'running',
  'done',
  'failed',
  'rejected',
] as const

/**
 * What agents asked for, one row each: the exact action, what a person
 * decided, and how it ended (`src/worker/services/approvals.ts`). No foreign
 * keys, as in `agent_keys`.
 */
export const approvals = sqliteTable(
  'approvals',
  {
    /** `apr_` + UUID. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    agentKeyId: text('agent_key_id').notNull(),
    action: text('action', { enum: approvalActions }).notNull(),
    /** The rule, flow, channel or write key. `null` for a person: that id is only in `user_id`. */
    targetId: text('target_id'),
    targetName: text('target_name'),
    /** The revision the agent read. An edit since then ends the approval. */
    targetRevision: integer('target_revision', { mode: 'number' }),
    /** The customer's user it is about. Deleting the user clears it, `input` and `result`. */
    userId: text('user_id'),
    /** JSON object: the stored action's input. `null` once its user was deleted. */
    input: text('input'),
    /** `running` is set by the one click that runs the action. Expiry is read from `expires_at`. */
    status: text('status', { enum: approvalStatuses }).notNull(),
    /** JSON object: what the action answered, or `{ code, message }` when it failed. */
    result: text('result'),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'number' }).notNull(),
    /** The `accounts.id` of who approved or rejected it. */
    decidedBy: text('decided_by'),
    decidedAt: integer('decided_at', { mode: 'number' }),
  },
  (table) => [
    index('approvals_product_status').on(
      table.productId,
      table.status,
      table.createdAt,
    ),
    // Deleting one user (`user-data.ts`).
    index('approvals_product_user')
      .on(table.productId, table.userId)
      .where(sql`user_id IS NOT NULL`),
    // The nightly prune.
    index('approvals_created').on(table.createdAt),
  ],
)

export const suppressionSources = [
  'link',
  'api',
  'dashboard',
  'reply',
  'provider',
  'complaint',
] as const

export type SuppressionSource = (typeof suppressionSources)[number]

/** What an unsubscribe stops: `marketing` leaves transactional messages, `everything` leaves none. */
export const reaches = ['marketing', 'everything'] as const

export type Reach = (typeof reaches)[number]

/** A row stops later sends to this user on this medium of this product (`src/worker/suppressions.ts`). */
export const suppressions = sqliteTable(
  'suppressions',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    /** A channel kind's `medium`: `email`, `whatsapp`. */
    medium: text('medium').notNull(),
    userId: text('user_id').notNull(),
    /** How the person unsubscribed: the link in a message, `/v1/unsubscribe`, the person's page, a `STOP` reply, or at the provider. `complaint` is only on an address. */
    source: text('source', { enum: suppressionSources }).notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    /** `null` on a row from before there was one: `everythingIn` in `suppressions.ts` reads it from the source. */
    reach: text('reach', { enum: reaches }),
    /** When "no marketing" was last chosen on the person's page: an older unsubscribe of their address then stops them from no more than that. */
    chosenAt: integer('chosen_at', { mode: 'number' }),
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.medium, table.userId] }),
  ],
)

/**
 * A row stops later sends to this address on this medium of this product,
 * whoever has it, also a user who comes later. No foreign key, as in `agent_keys`.
 */
export const addressSuppressions = sqliteTable(
  'address_suppressions',
  {
    productId: text('product_id').notNull(),
    medium: text('medium').notNull(),
    /** In the kind's one spelling (`addressSpelling`). */
    address: text('address').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    /** `null` on a row from before there was one: `marketing`. */
    reach: text('reach', { enum: reaches }),
    /** `complaint`: a person at the address marked a message as spam. `null`: `/v1/unsubscribe`. */
    source: text('source', { enum: ['complaint'] }),
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.medium, table.address] }),
  ],
)

/**
 * Addresses that bounced for good. Not an unsubscribe: it stops transactional
 * messages too, and subscribing again does not take it back
 * (`src/worker/bounces.ts`). No foreign key, as in `agent_keys`.
 */
export const bouncedAddresses = sqliteTable(
  'bounced_addresses',
  {
    productId: text('product_id').notNull(),
    medium: text('medium').notNull(),
    /** In the kind's one spelling (`addressSpelling`). */
    address: text('address').notNull(),
    /** The provider's words. */
    reason: text('reason').notNull(),
    /** The provider's time. */
    bouncedAt: integer('bounced_at', { mode: 'number' }).notNull(),
    /** When a person allowed it again. Only a bounce from after that stops it again. `null`: it is stopped. */
    allowedAt: integer('allowed_at', { mode: 'number' }),
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.medium, table.address] }),
  ],
)

/**
 * When a person last let messages through again at the provider, so a stop they
 * made before that, but that arrives after it, stops nothing (`suppressions.ts`).
 * No foreign key, as in `agent_keys`.
 */
export const providerResumes = sqliteTable(
  'provider_resumes',
  {
    productId: text('product_id').notNull(),
    medium: text('medium').notNull(),
    userId: text('user_id').notNull(),
    at: integer('at', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.medium, table.userId] }),
    // The nightly prune (`pipeline/prune.ts`).
    index('provider_resumes_at').on(table.at),
  ],
)

/**
 * Where a product gets its message events (docs/MESSAGE_EVENTS.md). No row:
 * nothing is stored or posted. No foreign key, as in `agent_keys`.
 */
export const messageEventUrls = sqliteTable('message_event_urls', {
  productId: text('product_id').primaryKey(),
  url: text('url').notNull(),
  /** Encrypted, and never returned (`services/message-events.ts`). */
  secret: text('secret').notNull(),
  createdAt: integer('created_at', { mode: 'number' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
  /** The last post that was answered 2xx. */
  lastOkAt: integer('last_ok_at', { mode: 'number' }),
  /** Why the last posts failed, `null` once all of them went through. */
  lastError: text('last_error'),
})

/**
 * The message events that still have to be posted; a posted one is deleted. The
 * trigger `deliveries_message_events` (migration 0028) adds the ones about a
 * message, in the same write that changes a delivery. The ones about a
 * subscription come from `suppressions.ts` and have a `body`. A migration that
 * makes the table `deliveries` again has to make the trigger again too.
 */
export const messageEvents = sqliteTable(
  'message_events',
  {
    /** `mev_…`, the same on every try. */
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    /** `sent`, `delivered`, `read`, `failed` or `skipped`; with a `body` `unsubscribed` or `resubscribed`. */
    type: text('type').notNull(),
    /** When it happened. */
    at: integer('at', { mode: 'number' }).notNull(),
    deliveryId: text('delivery_id').notNull(),
    /** The rule or the flow, with the name it had. A flow's message has a step. */
    ruleId: text('rule_id').notNull(),
    ruleName: text('rule_name'),
    flowStepId: text('flow_step_id'),
    eventId: text('event_id').notNull(),
    userId: text('user_id').notNull(),
    providerMessageId: text('provider_message_id'),
    reason: text('reason'),
    /** The rest of a subscription event as JSON. The columns about a message are empty then, and `user_id` too unless it is about one user. */
    body: text('body'),
    /** Of the message. `null` on an event about a subscription. */
    transactional: integer('transactional', { mode: 'boolean' }),
    /** Tries that failed. */
    attempts: integer('attempts', { mode: 'number' }).notNull().default(0),
    /** When the next try is due. */
    dueAt: integer('due_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('message_events_product_due').on(table.productId, table.dueAt),
    // Deleting one user (`user-data.ts`).
    index('message_events_product_user').on(table.productId, table.userId),
  ],
)

/**
 * Every message event of the last days (`limits.messageEvents.keptDays`), posted
 * or not, for the customer's server to list (`services/message-event-list.ts`).
 * The trigger `message_events_log` (migration 0036) copies each one as it is
 * stored, so whatever writes to `message_events` need not know of it.
 */
export const messageEventLog = sqliteTable(
  'message_event_log',
  {
    /** Never given out twice, or a cursor could pass over a row that got the number of a deleted one. */
    seq: integer('seq', { mode: 'number' }).primaryKey({ autoIncrement: true }),
    productId: text('product_id').notNull(),
    /** By the clock of the database, and never earlier than the one before it of the same product. */
    storedAt: integer('stored_at', { mode: 'number' }).notNull(),
    /** From here on as in `message_events`. */
    id: text('id').notNull(),
    type: text('type').notNull(),
    at: integer('at', { mode: 'number' }).notNull(),
    deliveryId: text('delivery_id').notNull(),
    ruleId: text('rule_id').notNull(),
    ruleName: text('rule_name'),
    flowStepId: text('flow_step_id'),
    eventId: text('event_id').notNull(),
    userId: text('user_id').notNull(),
    providerMessageId: text('provider_message_id'),
    reason: text('reason'),
    body: text('body'),
    transactional: integer('transactional', { mode: 'boolean' }),
  },
  (table) => [
    // The list, and the time of the one before.
    index('message_event_log_product_stored').on(
      table.productId,
      table.storedAt,
    ),
    // Deleting one user (`user-data.ts`), and the events that name them inside.
    index('message_event_log_product_user').on(table.productId, table.userId),
    index('message_event_log_product_body')
      .on(table.productId)
      .where(sql`body IS NOT NULL`),
    // The nightly prune (`pipeline/prune.ts`).
    index('message_event_log_stored').on(table.storedAt),
  ],
)

/**
 * The most messages one person gets on a medium (`message-cap.ts`). No row: no
 * cap. No foreign key, as in `agent_keys`.
 */
export const messageCaps = sqliteTable(
  'message_caps',
  {
    productId: text('product_id').notNull(),
    medium: text('medium').notNull(),
    messages: integer('messages', { mode: 'number' }).notNull(),
    days: integer('days', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.productId, table.medium] })],
)

export const deliveryStatuses = [
  'scheduled',
  'queued',
  'sending',
  'sent',
  'skipped',
  'failed',
] as const

export type DeliveryStatus = (typeof deliveryStatuses)[number]

export const deliveries = sqliteTable(
  'deliveries',
  {
    /** `dlv_` + the first 32 hex of SHA-256(`rule_id:event_id`): one rule and one event make one delivery. */
    id: text('id').primaryKey(),
    productId: text('product_id')
      .notNull()
      .references(() => products.id),
    ruleId: text('rule_id').notNull(),
    eventId: text('event_id').notNull(),
    userId: text('user_id').notNull(),
    /** The rule's channel; dispatch writes the channel it actually used. */
    channelId: text('channel_id').notNull(),
    status: text('status', { enum: deliveryStatuses }).notNull(),
    /** Why it was skipped or failed: a code (`rule_off`, `no_address`, …) or the adapter's sentence. */
    reason: text('reason'),
    /** When a `scheduled` row is due: the end of the rule's wait, or the next retry. The cron (`pipeline/tick.ts`) claims it. */
    dueAt: integer('due_at', { mode: 'number' }),
    attempts: integer('attempts', { mode: 'number' }).notNull().default(0),
    leaseUntil: integer('lease_until', { mode: 'number' }),
    toAddress: text('to_address'),
    /** JSON object of the rendered message fields, at most 4 KB. */
    rendered: text('rendered'),
    providerMessageId: text('provider_message_id'),
    /** The adapter's detail; for `missing_variable` the path, for `no_address` the trait, for `unsubscribed` and `frequency_cap` the medium. */
    lastError: text('last_error'),
    sentAt: integer('sent_at', { mode: 'number' }),
    /** The provider's own spelling of the address, only when it differs from the one sent to. */
    providerAddress: text('provider_address'),
    /** From the provider's callback. A `failed` one turns a `sent` row to `failed`. */
    deliveredAt: integer('delivered_at', { mode: 'number' }),
    readAt: integer('read_at', { mode: 'number' }),
    /** The last bounce the provider reported. `failed` with the reason `bounced`: for good. `sent`: only for now, with its words in `last_error`. */
    bouncedAt: integer('bounced_at', { mode: 'number' }),
    /** When the person marked it as spam. */
    complainedAt: integer('complained_at', { mode: 'number' }),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    /**
     * Both set on a flow's message, whose `rule_id` is then the flow's id.
     * `null` on a rule's. The row that says a flow used the event instead of the
     * rule it replaced (`convertedReason`) is the rule's, and has only the run.
     */
    flowRunId: text('flow_run_id'),
    flowStepId: text('flow_step_id'),
    /** The slow ladder of its rule or step, as it was at the last try, and when the first try was (`pipeline/not-now.ts`). */
    retryHours: text('retry_hours'),
    firstTriedAt: integer('first_tried_at', { mode: 'number' }),
    /** How often the provider said "not now for this person" and a later try was planned. */
    notNow: integer('not_now', { mode: 'number' }).notNull().default(0),
    /** Which of its ways the kind sent it, a key of the adapter's `routes`. `null` when the channel uses only one. */
    route: text('route'),
    /** The end of the last time it was held for its allowed hours (`send-hours.ts`). While it is, also its `due_at`. */
    heldUntil: integer('held_until', { mode: 'number' }),
    /** Its flow was stopped while it was about to go out: it ends with this reason where it would be held for its hours. */
    stoppedAs: text('stopped_as'),
    /** The medium whose cap it counts for since its last try, and when that was (`message-cap.ts`). `null`: for none. */
    countedOn: text('counted_on'),
    countedAt: integer('counted_at', { mode: 'number' }),
    /** The address it counts for, in its one spelling. `null` when the kind has none, and on a message from before there was one: it counts for its user. */
    countedTo: text('counted_to'),
    /** The kind of its rule or step (`rules.transactional`). */
    transactional: integer('transactional', { mode: 'boolean' })
      .notNull()
      .default(false),
    /** A try ended without an answer, so it may have gone out whatever its status says. A flow then sends nothing in its place. */
    mayBeSent: integer('may_be_sent', { mode: 'boolean' })
      .notNull()
      .default(false),
    /**
     * Waiting for the pace of this channel (`pipeline/pace.ts`). It is then
     * `scheduled` without a `due_at`, so nothing else claims it. Stays while the
     * cron has let it go and it is `queued`.
     */
    pacedOn: text('paced_on'),
    /** Its time, for its place in the line. */
    pacedFrom: integer('paced_from', { mode: 'number' }),
    /** Since when it waits for the pace, moved back by `paced_ms`. */
    pacedSince: integer('paced_since', { mode: 'number' }),
    /** How long it had waited for the pace before something else held it. */
    pacedMs: integer('paced_ms', { mode: 'number' }),
    /** When it was due, while a pause of its rule or flow holds it (`pipeline/pause.ts`). It then has no `due_at`. */
    pausedFrom: integer('paused_from', { mode: 'number' }),
    /** It was made for a user id that was merged into this one, so it counts for this person's cap whatever address it went to. */
    merged: integer('merged', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => [
    index('deliveries_status_due').on(table.status, table.dueAt),
    // The transactional ones that are due go out first (`pipeline/tick.ts`).
    index('deliveries_transactional_due')
      .on(table.dueAt)
      .where(sql`transactional = 1 AND status = 'scheduled'`),
    // What counts for the cap of one address (`message-cap.ts`).
    index('deliveries_counted_to')
      .on(table.productId, table.countedTo, table.countedAt)
      .where(sql`counted_to IS NOT NULL`),
    index('deliveries_product_created').on(table.productId, table.createdAt),
    index('deliveries_product_event').on(table.productId, table.eventId),
    // Deleting one user (`user-data.ts`).
    index('deliveries_product_user').on(table.productId, table.userId),
    // Receipts and replies (`pipeline/receipts.ts`, `pipeline/replies.ts`).
    index('deliveries_product_provider_message').on(
      table.productId,
      table.providerMessageId,
    ),
    index('deliveries_product_provider_address').on(
      table.productId,
      table.providerAddress,
    ),
    // The last message a channel sent, and whether a product ever sent one. A row enters it when it is sent.
    index('deliveries_product_channel_sent')
      .on(table.productId, table.channelId, table.sentAt)
      .where(sql`sent_at IS NOT NULL`),
    // The nightly prune (`pipeline/prune.ts`). Only finished rows are in it, so a send in progress never writes to it.
    index('deliveries_finished_updated')
      .on(table.updatedAt)
      .where(sql`status IN ('sent', 'skipped', 'failed')`),
    // The messages of one flow that are not over (`pipeline/flow-runs.ts`). A rule's message is never in it.
    index('deliveries_flow_status')
      .on(table.ruleId, table.status, table.flowRunId)
      .where(sql`flow_run_id IS NOT NULL`),
    // The messages a rule still has to send, once a flow replaced it (`pipeline/converted.ts`).
    index('deliveries_rule_waiting')
      .on(table.ruleId)
      .where(
        sql`flow_run_id IS NULL AND status IN ('scheduled', 'queued', 'sending')`,
      ),
    // The line of a channel with a pace, and who waits in one too long (`pipeline/pace.ts`).
    index('deliveries_paced')
      .on(table.pacedOn, table.status, table.transactional, table.pacedFrom)
      .where(sql`paced_on IS NOT NULL AND status IN ('scheduled', 'queued')`),
    index('deliveries_paced_since')
      .on(table.pacedSince)
      .where(sql`paced_on IS NOT NULL AND status IN ('scheduled', 'queued')`),
    // What a paused rule or flow holds (`pipeline/pause.ts`).
    index('deliveries_paused')
      .on(table.ruleId, table.pausedFrom)
      .where(sql`paused_from IS NOT NULL AND status = 'scheduled'`),
  ],
)
