/** Every limit from the plan, in one place. Later issues import these instead of writing the numbers again. */
export const limits = {
  requestBodyBytes: 32 * 1024,
  password: { min: 10, max: 200 },
  pbkdf2Rounds: 100_000,
  pbkdf2SaltBytes: 16,
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000,
  productName: { min: 1, max: 100 },
  writeKeyName: { min: 1, max: 100 },
  writeKeyCacheMs: 60_000,
  queueMessageBytes: 128 * 1024,
  eventName: { min: 1, max: 100 },
  userId: { min: 1, max: 200 },
  eventId: { min: 1, max: 200 },
  activeWriteKeysPerProduct: 5,
  channelsPerProduct: 20,
  channelName: { min: 1, max: 100 },
  /** One text value of a channel's config or message. */
  channelFieldChars: 4000,
  /** Values in one `list` field. */
  channelListItems: 50,
  rulesPerProduct: 100,
  ruleName: { min: 1, max: 100 },
  conditionsPerRule: 10,
  waitSeconds: { min: 0, max: 30 * 24 * 60 * 60 },
  eventAgeThatMayStartRuleMs: 24 * 60 * 60 * 1000,
  sendTimeoutMs: 10_000,
  retryDelaysMs: [
    60_000,
    5 * 60_000,
    30 * 60_000,
    2 * 60 * 60_000,
    6 * 60 * 60_000,
  ],
  /** Attempts a delivery gets: the first and one after each step of `retryDelaysMs`. */
  sendAttempts: 6,
  /** `deliveries.rendered`, the message as sent. */
  renderedBytes: 4 * 1024,
  /** One page of the Activity screen. */
  deliveriesPerPage: 50,
  leaseQueuedMs: 10 * 60_000,
  leaseSendingMs: 2 * 60_000,
  dueRowsPerTick: 1000,
  /** One claim of due rows: one `UPDATE … RETURNING` and one `sendBatch`. */
  dueRowsPerPage: 100,
  eventRetentionDays: 90,
  deliveryRetentionDays: 180,
} as const
