/**
 * Builds copy-paste prompts for coding agents so people can hand Catalyst setup
 * straight to their agent instead of piecing together keys, docs, and rules.
 *
 * This module stays generic over channel kinds: it reads only `label` and
 * `recipientTrait` from `/api/channel-kinds` and never names a kind.
 */

export type PromptChannelKind = {
  kind: string
  label: string
  recipientTrait: string | null
}

export type PromptChannel = {
  id: string
  name: string
  kind: string
  kind_label: string
}

export type PromptCondition = {
  path: string
  op: string
  value?: string | number | boolean
}

export type PromptRule = {
  id: string
  name: string
  event_name: string
  conditions: PromptCondition[]
  wait_seconds?: number
  unless_event: string | null
  channel_id: string
  channel: { name: string; kind: string } | null
  message: Record<string, unknown>
  enabled: boolean
}

export type RuleRequirements = {
  eventName: string
  unlessEvent: string | null
  propertyPaths: string[]
  traitPaths: string[]
}

const templatePathPattern =
  /\{\{\s*(event\.properties|user\.traits)\.([A-Za-z0-9_.-]+)(?:\s*\|[^}]*)?\s*\}\}/g

function addFromString(
  text: string,
  propertyPaths: Set<string>,
  traitPaths: Set<string>,
) {
  for (const match of text.matchAll(templatePathPattern)) {
    const scope = match[1]
    const key = match[2]
    if (!key) continue
    if (scope === 'event.properties') propertyPaths.add(key)
    else if (scope === 'user.traits') traitPaths.add(key)
  }
}

/** Collects the event properties and user traits a rule reads in conditions or message templates. */
export function extractRuleRequirements(rule: PromptRule): RuleRequirements {
  const propertyPaths = new Set<string>()
  const traitPaths = new Set<string>()

  for (const condition of rule.conditions) {
    if (condition.path.startsWith('properties.')) {
      const key = condition.path.slice('properties.'.length)
      if (key) propertyPaths.add(key)
    } else if (condition.path.startsWith('traits.')) {
      const key = condition.path.slice('traits.'.length)
      if (key) traitPaths.add(key)
    }
  }

  for (const value of Object.values(rule.message)) {
    if (typeof value === 'string') {
      addFromString(value, propertyPaths, traitPaths)
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          addFromString(item, propertyPaths, traitPaths)
        }
      }
    }
  }

  return {
    eventName: rule.event_name,
    unlessEvent: rule.unless_event,
    propertyPaths: [...propertyPaths].sort(),
    traitPaths: [...traitPaths].sort(),
  }
}

/** Builds a nested example object from dotted keys (e.g. `cart.total` -> `{ cart: { total: "<value>" } }`). */
function exampleObject(paths: string[]): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  for (const path of paths) {
    const parts = path.split('.').filter(Boolean)
    if (parts.length === 0) continue
    let current: Record<string, unknown> = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (!part) continue
      if (i === parts.length - 1) {
        if (!(part in current)) current[part] = `<${part}>`
      } else {
        const next = current[part]
        if (typeof next === 'object' && next !== null && !Array.isArray(next)) {
          current = next as Record<string, unknown>
        } else {
          const child: Record<string, unknown> = {}
          current[part] = child
          current = child
        }
      }
    }
  }
  return root
}

function keySection(writeKey: string | null | undefined, productId: string) {
  if (writeKey) {
    return [
      `Write key: ${writeKey}`,
      'Store this value in an environment variable named CATALYST_WRITE_KEY on the server. Never commit it, and never put it in a browser or mobile app.',
      '',
    ]
  }
  return [
    `Write key: use CATALYST_WRITE_KEY from this server's environment (or create one on this product's Home screen or under Settings → Write keys — it starts with ck_ and is shown once). Never commit it, and never put it in a browser or mobile app. Where a call says YOUR_WRITE_KEY, send that value.`,
    '',
    `Confirm your setup belongs to product ${productId}.`,
    '',
  ]
}

function authHeader(writeKey: string | null | undefined): string {
  return `Authorization: Bearer ${writeKey ? '$CATALYST_WRITE_KEY' : 'YOUR_WRITE_KEY'}`
}

/** One ready `curl` call for quick manual verification. */
export function buildTrackCurl(
  origin: string,
  writeKey?: string | null,
): string {
  return [
    `curl -X POST ${origin}/v1/track \\`,
    `  -H "Authorization: Bearer ${writeKey || 'YOUR_WRITE_KEY'}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '{"event": "signed_up", "user_id": "u_1", "event_id": "signed_up:u_1"}'`,
  ].join('\n')
}

/**
 * The complete agent setup prompt for a product.
 * When `writeKey` is passed (right after creating one), the secret is embedded
 * directly so the user only copies once.
 */
export function buildSetupPrompt({
  origin,
  productId,
  productName,
  writeKey,
  channels = [],
  channelKinds = [],
  rules = [],
}: {
  origin: string
  productId: string
  productName?: string
  writeKey?: string | null
  channels?: PromptChannel[]
  channelKinds?: PromptChannelKind[]
  rules?: PromptRule[]
}): string {
  const kindOf = new Map(channelKinds.map((kind) => [kind.kind, kind]))
  const traitChannels = channels
    .map((channel) => ({
      channel,
      recipientTrait: kindOf.get(channel.kind)?.recipientTrait ?? null,
    }))
    .filter(
      (entry): entry is { channel: PromptChannel; recipientTrait: string } =>
        Boolean(entry.recipientTrait),
    )
  const sampleTraits = [
    ...new Set(traitChannels.map((entry) => entry.recipientTrait)),
  ]
  // The identify sample shows the traits the connected channels need, or email when none do.
  const identifyTraits = (sampleTraits.length > 0 ? sampleTraits : ['email'])
    .map((trait) => `"${trait}": "<${trait}>"`)
    .join(', ')
  const header = authHeader(writeKey)
  const productLine = productName
    ? `Product: ${productName} (${productId})`
    : `Product: ${productId}`

  const lines: string[] = [
    "Set up Catalyst event tracking in this app's server code using plain HTTP. There is no SDK.",
    '',
    `Host: ${origin}`,
    productLine,
    ...keySection(writeKey, productId),
    'Steps:',
    writeKey
      ? '1. Save the write key above in CATALYST_WRITE_KEY on the server (never commit it or expose it to clients).'
      : '1. Ensure CATALYST_WRITE_KEY is set in this server environment (never commit it or expose it to clients).',
    `2. Verify the key with GET ${origin}/v1/ping. A live key answers 200 and product_id is ${productId}.`,
    '3. Inspect this codebase and find the real server-side moments that matter (such as sign-up, onboarding, and payment). Send each one with POST /v1/track using snake_case names, this app\'s user id, and a deterministic event_id. A job that has many at once can send up to 100 in one call: POST /v1/track/batch with {"events": [...]}, and each is answered by itself in "results".',
    '4. Send user traits with POST /v1/identify before events that depend on them (especially any traits listed below).',
    '5. Send one real test event and confirm it returns 202 so it shows up on the Events screen.',
    '',
    `Check the key (200, product_id = ${productId}):`,
    `GET ${origin}/v1/ping`,
    header,
    '',
    'Track an event (202 = accepted):',
    `POST ${origin}/v1/track`,
    header,
    'Content-Type: application/json',
    '{',
    '  "event": "order_paid",',
    '  "user_id": "<this app\'s user id>",',
    '  "event_id": "order_paid:<order id>",',
    '  "properties": { "order_id": "<order id>" }',
    '}',
    '',
    'Identify a user (200 = traits stored immediately):',
    `POST ${origin}/v1/identify`,
    header,
    'Content-Type: application/json',
    '{',
    '  "user_id": "<this app\'s user id>",',
    `  "traits": { ${identifyTraits} }`,
    '}',
  ]

  if (traitChannels.length > 0) {
    lines.push('', 'Connected channels and required user traits:')
    for (const { channel, recipientTrait } of traitChannels) {
      lines.push(
        `- ${channel.name} (${channel.kind_label}): send user trait "${recipientTrait}" via /v1/identify so messages can reach this user.`,
      )
    }
  }

  const activeRules = rules.filter((rule) => rule.enabled)
  if (activeRules.length > 0) {
    lines.push('', 'Existing rules and the exact events/data they expect:')
    for (const rule of activeRules) {
      const req = extractRuleRequirements(rule)
      const details: string[] = [`event "${req.eventName}"`]
      if (req.unlessEvent) details.push(`unless "${req.unlessEvent}"`)
      if (req.propertyPaths.length > 0) {
        details.push(`properties: ${req.propertyPaths.join(', ')}`)
      }
      if (req.traitPaths.length > 0) {
        details.push(`traits: ${req.traitPaths.join(', ')}`)
      }
      lines.push(`- ${rule.name}: ${details.join(' · ')}`)
    }
  }

  lines.push(
    '',
    'Rules:',
    '- event and user_id are required. event is 1 to 100 characters. user_id and event_id are 1 to 200.',
    '- Build event_id from the fact, like order_paid:<order id>. The same event_id twice is stored once, and the second call still answers 202, so a retry is safe. With no event_id, a retry is stored as a second event.',
    '- properties is an optional object of facts about this event. traits is an optional object of facts about the user. identify requires traits.',
    '- Traits merge one key at a time. A sent key replaces the stored value, null removes that key, and omitted keys stay. Traits on track land when the event is stored, a moment later. Traits on identify are stored before the response.',
    '- occurred_at is optional ISO 8601 with Z or an offset, such as 2026-12-19T08:30:00.000Z. Omit it to use the time the call arrived. A time in the future is stored as that arrival time.',
    '- The body is at most 32 KB. One key allows 1000 calls a minute, then 429 rate_limited.',
    '- A failed call answers {"error":{"code":"invalid_key","message":"…"}}. 401 invalid_key: the key is missing, unknown, or revoked. A revoked key can work for up to 60 seconds. 400 invalid_body names the field. 413 body_too_large. 503 queue_unavailable: send the same event_id again.',
    '- Someone who used the app as a guest and then made an account has two user ids. POST /v1/merge with {"user_id": "<the guest id>", "into_user_id": "<the account id>"} makes them one person: traits, events, messages and unsubscribes go to the account id, and so does a later call with the guest id. It cannot be undone and needs a key with full access. Call it only where this app itself links the two, never because an email or phone is the same. Leave it out when this app has no such moment.',
    "- Send the moments this app already has, such as sign-up and payment. Name each event in snake_case and use this app's own user id. Do not invent events that do not happen here.",
  )

  return lines.join('\n')
}

/** A focused prompt for wiring up one connected channel in the app's server code. */
export function buildChannelPrompt({
  origin,
  productId,
  channel,
  kind,
}: {
  origin: string
  productId: string
  channel: PromptChannel
  kind: PromptChannelKind
}): string {
  const recipientTrait = kind.recipientTrait
  if (recipientTrait) {
    return [
      `Make sure this app sends the "${recipientTrait}" user trait to Catalyst so the "${channel.name}" (${channel.kind_label}) channel can reach users.`,
      '',
      `Host: ${origin}`,
      `Product: ${productId}`,
      'Auth: Authorization: Bearer $CATALYST_WRITE_KEY (server-only env var)',
      '',
      `POST ${origin}/v1/identify`,
      'Content-Type: application/json',
      JSON.stringify(
        {
          user_id: "<this app's user id>",
          traits: { [recipientTrait]: `<user's ${recipientTrait}>` },
        },
        null,
        2,
      ),
      '',
      'Rules:',
      `- Send ${recipientTrait} whenever a user signs up or updates it, before sending events that trigger messages.`,
      '- Call /v1/identify from the server only; 200 means the trait is stored immediately.',
      '- A null trait value removes that trait.',
    ].join('\n')
  }

  return [
    `This app is connected to Catalyst channel "${channel.name}" (${channel.kind_label}).`,
    '',
    `Host: ${origin}`,
    `Product: ${productId}`,
    '',
    'This channel delivers to one fixed endpoint of yours (it needs no per-user address trait).',
    'Each delivery is a POST with these headers:',
    'X-Catalyst-Timestamp: <unix seconds>',
    'X-Catalyst-Signature: sha256=<hex HMAC-SHA256(secret, timestamp + "." + raw body)>',
    'Idempotency-Key: <delivery id>',
    '',
    'Make sure the configured endpoint:',
    '- Reads the raw request body before parsing it, recomputes HMAC-SHA256 over X-Catalyst-Timestamp + "." + raw body with the channel secret, and compares it in constant time with the hex after "sha256=" in X-Catalyst-Signature. An HMAC over the body alone never matches.',
    '- Refuses a timestamp more than 5 minutes from its own clock (a replayed request).',
    '- Answers 2xx quickly for both delivery calls and verification pings.',
    '- Deduplicates repeated deliveries using the Idempotency-Key header (or delivery_id in the JSON body).',
  ].join('\n')
}

/** A focused prompt for wiring up the exact event, properties, and traits a rule expects. */
export function buildRulePrompt({
  origin,
  productId,
  rule,
  kind,
}: {
  origin: string
  productId: string
  rule: PromptRule
  /** The kind of the rule's channel; null only when the rule's channel was removed. */
  kind: PromptChannelKind | null
}): string {
  const req = extractRuleRequirements(rule)
  const recipientTrait = kind?.recipientTrait ?? null
  const allTraits = [
    ...new Set([
      ...(recipientTrait ? [recipientTrait] : []),
      ...req.traitPaths,
    ]),
  ]

  const trackBody: Record<string, unknown> = {
    event: req.eventName,
    user_id: "<this app's user id>",
    event_id: `${req.eventName}:<unique id>`,
  }
  if (req.propertyPaths.length > 0) {
    trackBody.properties = exampleObject(req.propertyPaths)
  }

  const lines: string[] = [
    `Wire up the Catalyst event and user data needed for rule "${rule.name}".`,
    '',
    `Host: ${origin}`,
    `Product: ${productId}`,
    'Auth: Authorization: Bearer $CATALYST_WRITE_KEY (server-only env var)',
  ]

  if (allTraits.length > 0) {
    lines.push(
      '',
      '1. Send these user traits first (200 = stored immediately):',
      `POST ${origin}/v1/identify`,
      'Content-Type: application/json',
      JSON.stringify(
        {
          user_id: "<this app's user id>",
          traits: exampleObject(allTraits),
        },
        null,
        2,
      ),
    )
  }

  lines.push(
    '',
    `${allTraits.length > 0 ? '2' : '1'}. Send this event when it happens (202 = accepted):`,
    `POST ${origin}/v1/track`,
    'Content-Type: application/json',
    JSON.stringify(trackBody, null, 2),
  )

  if (req.unlessEvent) {
    lines.push(
      '',
      `Also send "${req.unlessEvent}" (same user_id, deterministic event_id) if the user completes that cancelling action before the rule fires.`,
    )
  }

  if (rule.conditions.length > 0) {
    lines.push('', 'Conditions this rule checks:')
    for (const condition of rule.conditions) {
      const value =
        condition.value === undefined
          ? ''
          : ` ${JSON.stringify(condition.value)}`
      lines.push(`- ${condition.path} ${condition.op}${value}`)
    }
  }

  return lines.join('\n')
}

/** What a flow asks of the customer's app. */
export type PromptFlow = {
  name: string
  event: string
  /** The other events it looks for: its exit events and the ones in its conditions. */
  otherEvents: string[]
  /** The event it is measured by, when no other part of it looks for that one. */
  goalEvent: string | null
  /** Of the trigger and of every condition step, like `traits.plan`. */
  paths: string[]
  /** The property that says which order an event is about; every event of the flow carries it. */
  key: string | null
  messages: Record<string, unknown>[]
  /** The traits its channels send to. */
  recipientTraits: string[]
}

/** The prompt that makes an app send everything one flow needs. */
export function buildFlowPrompt({
  origin,
  productId,
  flow,
}: {
  origin: string
  productId: string
  flow: PromptFlow
}): string {
  const properties = new Set<string>()
  const traits = new Set(flow.recipientTraits)
  for (const path of flow.paths) {
    if (path.startsWith('properties.')) properties.add(path.slice(11))
    if (path.startsWith('traits.')) traits.add(path.slice(7))
  }
  for (const text of flow.messages.flatMap(Object.values).flat()) {
    if (typeof text === 'string') addFromString(text, properties, traits)
  }
  const userId = "<this app's user id>"
  const lines = [
    `Make this app send what the Catalyst flow ${JSON.stringify(flow.name)} needs.`,
    '',
    `Host: ${origin}`,
    `Product: ${productId}`,
    'Auth: Authorization: Bearer $CATALYST_WRITE_KEY (server-only env var)',
  ]
  if (traits.size > 0) {
    lines.push(
      '',
      'Send these user traits before the event (200 = stored immediately):',
      `POST ${origin}/v1/identify`,
      'Content-Type: application/json',
      JSON.stringify(
        { user_id: userId, traits: exampleObject([...traits].sort()) },
        null,
        2,
      ),
    )
  }
  lines.push(
    '',
    'Send this event when it happens. It starts the flow for that user (202 = accepted):',
    `POST ${origin}/v1/track`,
    'Content-Type: application/json',
    JSON.stringify(
      {
        event: flow.event,
        user_id: userId,
        event_id: `${flow.event}:<unique id>`,
        ...(properties.size > 0
          ? { properties: exampleObject([...properties].sort()) }
          : {}),
      },
      null,
      2,
    ),
  )
  const others = [...new Set(flow.otherEvents)].filter(Boolean)
  if (others.length > 0) {
    lines.push(
      '',
      `Send these too, with the same user_id and an event_id that stays the same for the same thing. The flow ends or changes its way when they happen: ${others.map((name) => JSON.stringify(name)).join(', ')}.`,
    )
    if (flow.key !== null) {
      lines.push(
        `Each of them needs "${flow.key}" with the same value as in the event that starts the flow: it says which one they are about. Without it they do nothing.`,
      )
    }
  }
  const { goalEvent } = flow
  if (goalEvent && goalEvent !== flow.event && !others.includes(goalEvent)) {
    lines.push(
      '',
      `Send ${JSON.stringify(goalEvent)} too, in the same way${flow.key === null ? '' : ` and with the same "${flow.key}"`}. The flow is measured by how many people do it.`,
    )
  }
  return lines.join('\n')
}

/** Picks a short, readable default name for a key created from the one-click agent setup flow. */
export function nextAgentKeyName(
  existing: { name: string }[],
  base = 'Agent setup',
): string {
  const used = new Set(existing.map((key) => key.name))
  if (!used.has(base)) return base
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} ${i}`
    if (!used.has(candidate)) return candidate
  }
  return base
}
