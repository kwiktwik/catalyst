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
    /** Lower case. */
    email: text('email').notNull(),
    /** `pbkdf2$<rounds>$<salt base64>$<hash base64>` */
    passwordHash: text('password_hash').notNull(),
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [uniqueIndex('accounts_email_unique').on(table.email)],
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
  },
  (table) => [index('products_account_id').on(table.accountId)],
)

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
  },
  (table) => [
    uniqueIndex('write_keys_key_hash_unique').on(table.keyHash),
    index('write_keys_product_id').on(table.productId),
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
  },
  (table) => [
    primaryKey({ columns: [table.productId, table.eventId] }),
    index('events_product_received').on(table.productId, table.receivedAt),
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
  (table) => [primaryKey({ columns: [table.productId, table.userId] })],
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
    createdAt: integer('created_at', { mode: 'number' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'number' }).notNull(),
    deletedAt: integer('deleted_at', { mode: 'number' }),
  },
  (table) => [index('channels_product_id').on(table.productId)],
)
