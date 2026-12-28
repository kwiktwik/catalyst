import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { maskAnyAddress, redact } from '../src/worker/mcp/redact'
import { flowOf, liveFlow, wait } from './flows'
import { addMessages } from './home'
import { type Mcp, mcpFor } from './mcp'
import { createRuleOk, deliveryRows, drainAll } from './rules'
import {
  type EmailSetup,
  emailsSent,
  identifyOk,
  linkOf,
  newEmailSetup,
} from './unsubscribe'
import { setDelivery, trackOk } from './waits'

/** KWIK-2171 5.7: no unsubscribe link and no known address in any tool's result. */

afterEach(() => {
  vi.unstubAllGlobals()
})

const email = 'asha.rao+shop@example.com'
const phone = '+919876543210'
/** The same two, as people and systems write them. */
const written = [
  email,
  'Asha.Rao+Shop@Example.com',
  encodeURIComponent(email),
  phone,
  '919876543210',
  '+91 98765 43210',
  '98765-43210',
  '(987) 654-3210',
]

/** What must not be anywhere in a result, whatever is between the digits. */
function leaks(text: string): string[] {
  const found: string[] = []
  if (/asha\.rao/i.test(text)) found.push('email')
  if (/9\D{0,3}8\D{0,3}7\D{0,3}6\D{0,3}5\D{0,3}4/.test(text)) {
    found.push('phone')
  }
  if (/\/u\/|WyJ[\w-]{10}/.test(text)) found.push('unsubscribe link')
  return found
}

type World = {
  setup: EmailSetup
  mcp: Mcp
  link: string
  messageId: string
  flowId: string
}

/** One person whose address and link are in every place 5.7 lists. */
async function newWorld(): Promise<World> {
  const setup = await newEmailSetup()
  await createRuleOk(setup, {
    event_name: 'signed_up',
    channel_id: setup.channelId,
    message: {
      subject: 'Hi {{ user.traits.email }}',
      html: '<p>{{ user.traits.phone }} <a href="{{ unsubscribe_url }}">Stop</a></p>',
      text: '{{ event.properties.note }} {{ unsubscribe_url }}',
    },
    enabled: true,
  })
  await createRuleOk(setup, {
    name: 'By contact',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    conditions: [{ path: 'properties.contact', op: 'eq', value: 'nobody' }],
    message: { subject: 'x', html: 'x' },
    enabled: true,
  })
  await createRuleOk(setup, {
    name: 'By link',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    conditions: [{ path: 'properties.link', op: 'eq', value: 'none' }],
    message: { subject: 'x', html: 'x' },
    enabled: true,
  })
  await createRuleOk(setup, {
    name: 'By long text',
    event_name: 'signed_up',
    channel_id: setup.channelId,
    conditions: [{ path: 'properties.cut', op: 'eq', value: 'none' }],
    message: { subject: 'x', html: 'x' },
    enabled: true,
  })
  await identifyOk(setup, 'u_1', { email, phone })
  await identifyOk(setup, 'u_2', { email, phone })

  // The first message gives the person's real link; the second event carries it.
  await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'e:1',
    properties: { note: 'Hello' },
  })
  await drainAll(setup)
  const link = linkOf(emailsSent(setup.provider)[0])
  await identifyOk(setup, 'u_1', {
    email,
    phone,
    bio: `Write to ${written.join(' or ')}, or ${link}`,
    [email]: 'a key',
    nested: { list: [{ link, digits: 919876543210 }] },
  })
  await trackOk(setup, {
    event: 'signed_up',
    user_id: 'u_1',
    event_id: 'e:2',
    properties: {
      contact: email,
      link,
      note: written.join(' | '),
      // Cut inside the address when it is kept as an outcome.
      cut: `${'x'.repeat(88)}${email}`,
      mirrored: link.replace('catalyst.kwiktwik.com', 'mirror.example.org'),
      encoded: encodeURIComponent(link),
    },
  })
  await drainAll(setup)
  // The same in a flow: what Test fills in, and a trigger that quotes an address.
  const flow = await liveFlow(setup, {
    trigger: { event: 'signed_up', conditions: [] },
    exit_events: ['order_paid'],
    steps: [
      {
        id: 'm1',
        type: 'message',
        channel_id: setup.channelId,
        message: {
          subject: '{{ user.traits.bio }}',
          html: '{{ event.properties.note }} {{ unsubscribe_url }}',
        },
      },
      {
        id: 'c1',
        type: 'condition',
        all: [
          { path: 'properties.contact', op: 'eq', value: 'nobody' },
          { path: 'properties.link', op: 'eq', value: 'none' },
        ],
        yes: [],
        no: [wait('w1')],
      },
    ],
  })
  const rows = await deliveryRows(setup.productId)
  const messageId = rows.find((row) => row.event_id === 'e:2')?.id ?? ''
  await setDelivery(messageId, {
    status: 'failed',
    reason: `The provider refused ${email}.`,
    last_error: `${JSON.stringify({ to: written, link })} ${'x'.repeat(400)}${email.slice(0, 12)}`,
    provider_address: '919876543210',
  })
  return {
    setup,
    mcp: await mcpFor(setup, 'build'),
    link,
    messageId,
    flowId: flow.id,
  }
}

it('5.7: an address and an unsubscribe link in every place are in no tool’s result', async () => {
  const { setup, mcp, link, messageId, flowId } = await newWorld()

  // They really are in every place first, or this test would prove nothing.
  const stored = async (sql: string) =>
    JSON.stringify(
      (await env.DB.prepare(sql).bind(setup.productId).all()).results,
    )
  for (const sql of [
    'SELECT traits FROM profiles WHERE product_id = ?1',
    'SELECT properties FROM events WHERE product_id = ?1',
    'SELECT rendered FROM deliveries WHERE product_id = ?1',
    'SELECT last_error FROM deliveries WHERE product_id = ?1',
  ]) {
    expect(await stored(sql), sql).toContain(email)
    expect(await stored(sql), sql).toContain(link)
  }
  expect(
    await stored('SELECT to_address FROM deliveries WHERE product_id = ?1'),
  ).toContain(email)
  const outcomes = await stored(
    'SELECT outcomes FROM events WHERE product_id = ?1',
  )
  expect(outcomes).toContain(email)
  expect(outcomes).toContain('/u/WyJ')
  expect(outcomes).toContain('asha.rao+sh…')

  const { channelId } = setup
  const rules = (await mcp.tool('list_rules')).json.rules as {
    rule_id: string
  }[]
  const ruleId = rules[0]?.rule_id ?? ''
  const writeKeys = (await mcp.tool('check_setup')).json.write_keys as {
    write_key_id: string
  }[]
  const calls: Record<string, Record<string, unknown>[]> = {
    check_setup: [{}],
    get_guide: [{}, { step: 'connect_app' }, { step: 'flows' }],
    list_channel_kinds: [{}],
    list_channels: [{}],
    list_templates: [{ channel_id: channelId }],
    get_channel_setup: [{ channel_id: channelId }],
    list_rules: [{}],
    get_rule: rules.map(({ rule_id }) => ({ rule_id })),
    preview_message: [
      {
        event_name: 'signed_up',
        channel_id: channelId,
        message: {
          subject: '{{ user.traits.bio }}',
          html: '{{ event.properties.note }} {{ unsubscribe_url }}',
        },
      },
    ],
    list_flows: [{}],
    get_flow: [{ flow_id: flowId }],
    list_flow_people: [{ flow_id: flowId }, { flow_id: flowId, step_id: 'w1' }],
    list_events: [{}, { event_id: 'e:2' }],
    list_event_names: [{}],
    list_messages: [{}, { status: 'failed' }],
    explain: [{ id: 'e:2' }, { id: messageId }],
    get_person: [{ user_id: 'u_1' }],
    get_approval: [],
    request_write_key: [{ name: 'Server' }],
    revoke_write_key: writeKeys.map(({ write_key_id }) => ({ write_key_id })),
    rename_channel: [{ channel_id: channelId, name: 'Post', revision: 1 }],
    request_channel_connection: [{ kind: 'email_resend' }],
    request_channel_change: [{ channel_id: channelId, name: 'New' }],
    send_test_message: [
      {
        channel_id: channelId,
        to: email,
        message: { subject: `For ${email}`, html: link },
      },
    ],
    remove_channel: [{ channel_id: channelId, revision: 2 }],
    create_rule: [
      {
        request_id: 'one',
        name: 'By trait',
        event_name: 'signed_up',
        channel_id: channelId,
        message: { subject: '{{ user.traits.email }}', html: 'x' },
      },
    ],
    update_rule: [{ rule_id: ruleId, revision: 1, name: 'Hello' }],
    test_rule: [{ rule_id: ruleId, event_id: 'e:2' }],
    turn_on_rule: [{ rule_id: ruleId, revision: 1 }],
    pause_rule: [{ rule_id: ruleId }],
    resume_rule: [{ rule_id: ruleId, revision: 1 }],
    turn_off_rule: [{ rule_id: ruleId }],
    delete_rule: [{ rule_id: ruleId, revision: 2 }],
    unsubscribe_person: [{ user_id: 'u_1', medium: 'email' }],
    resubscribe_person: [{ user_id: 'u_1', medium: 'email' }],
    delete_person: [{ user_id: 'u_1' }],
    merge_people: [{ user_id: 'u_1', into_user_id: 'u_2' }],
    create_flow: [
      {
        request_id: 'two',
        name: 'By trait',
        definition: flowOf([
          {
            id: 'm1',
            type: 'message',
            channel_id: channelId,
            message: { subject: '{{ user.traits.email }}', html: link },
          },
        ]),
      },
    ],
    update_flow: [{ flow_id: flowId, revision: 2, name: 'Hello' }],
    test_flow: [{ flow_id: flowId, event_id: 'e:2' }],
    convert_rule: [{ rule_id: rules[1]?.rule_id }],
    publish_flow: [{ flow_id: flowId, revision: 3 }],
    pause_flow: [{ flow_id: flowId }],
    resume_flow: [{ flow_id: flowId, revision: 3 }],
    turn_off_flow: [{ flow_id: flowId, people: 'finish' }],
    remove_person_from_flow: [{ flow_id: flowId, user_id: 'u_1' }],
    delete_flow: [{ flow_id: flowId, revision: 4 }],
  }
  const { tools } = await mcp.client.listTools()
  expect(Object.keys(calls)).toEqual(tools.map((tool) => tool.name))
  const seen: Record<string, string> = {}
  for (const [name, inputs] of Object.entries(calls)) {
    for (const input of inputs) {
      const { text, json, isError } = await mcp.tool(name, input)
      if (name.includes('flow')) expect(isError, `${name}: ${text}`).toBe(false)
      expect(leaks(text), `${name}: ${text}`).toEqual([])
      seen[name] = (seen[name] ?? '') + text
      if (!json.approval_id) continue
      const asked = await mcp.tool('get_approval', {
        approval_id: json.approval_id,
      })
      expect(asked.json.status, name).toBe('pending')
      expect(leaks(asked.text), `${name}: ${asked.text}`).toEqual([])
    }
  }
  // Masked, not dropped: the last 4 characters are left, and the ids tools need.
  for (const name of [
    'preview_message',
    'list_events',
    'list_messages',
    'explain',
    'get_person',
    'test_rule',
    'test_flow',
  ]) {
    expect(seen[name], name).toContain('••••.com')
    expect(seen[name], name).toContain('••••3210')
    expect(seen[name], name).toContain('[unsubscribe link]')
    expect(seen[name], name).toContain('u_1')
  }
})

it('5.7: an address a person had before is masked too, while their messages show it', async () => {
  const { setup, mcp } = await newWorld()
  await identifyOk(setup, 'u_1', { email: 'new@example.org' })
  for (const [name, input] of [
    ['explain', { id: 'e:2' }],
    ['list_messages', {}],
  ] as const) {
    const { text } = await mcp.tool(name, input)
    expect(leaks(text), name).not.toContain('email')
  }
})

it('5.7: a provider’s words in "Needs attention" and on a channel are masked too', async () => {
  const { setup, mcp, link } = await newWorld()
  const [rule] = (await mcp.tool('list_rules')).json.rules as {
    rule_id: string
  }[]
  await addMessages(
    setup,
    {
      ruleId: rule?.rule_id ?? '',
      channelId: setup.channelId,
      status: 'failed',
      reason: `Refused ${email} and ${phone}, see ${link}`,
    },
    25,
  )
  await env.DB.prepare(
    "UPDATE channels SET status = 'error', status_reason = ?2 WHERE id = ?1",
  )
    .bind(setup.channelId, `Blocked after ${email}, see ${link}`)
    .run()
  const status = await mcp.tool('check_setup')
  expect(
    (status.json.problems as { code: string }[]).map(({ code }) => code),
  ).toEqual(expect.arrayContaining(['channel_error', 'messages_stopped']))
  for (const { text } of [status, await mcp.tool('list_channels')]) {
    expect(text).toContain('••••.com')
    expect(leaks(text)).toEqual([])
  }
})

describe('5.7: the filter by itself', () => {
  const data = (value: unknown) => ({ customer_data: { value } })
  const out = (value: unknown, addresses: string[]) =>
    (
      redact(data(value), addresses) as {
        customer_data: { value: unknown }
      }
    ).customer_data.value

  it.each([
    ['98 76 54 32 10', ['9876543210'], '••••3210'],
    ['call 0-98765-43210 now', [phone], 'call 0-••••3210 now'],
    ['+91%2098765%2043210', [phone], '••••3210'],
    [9876543210, [phone], '••••3210'],
    [42, [phone], 42],
    ['ASHA&#64;example.com', ['asha@example.com'], '••••.com'],
    ['asha\\u0040example.com', ['asha@example.com'], '••••.com'],
    // An address of four characters or less is masked only as a whole value.
    ['abcd', ['abcd'], '••••'],
    ['abcdef', ['abcd'], 'abcdef'],
    ['Order 12345 for Asha', [phone, email], 'Order 12345 for Asha'],
    ['mirasha@example.com.au', ['x@y.z'], 'mirasha@example.com.au'],
  ])('%j with %j is %j', (value, addresses, expected) => {
    expect(out(value, addresses)).toEqual(expected)
  })

  const token = `WyJwcm9kXzEiLCJlbWFpbCIsInVfMSJd.${'s'.repeat(43)}`
  it.each([
    `https://a.example/u/${token}`,
    `http://localhost:5173/u/${token}/resubscribe`,
    `a.example/u/${token}`,
    `https://track.example/c?to=${encodeURIComponent(`https://a.example/u/${token}`)}`,
    token,
    // Cut in the token, as outcomes and errors are.
    `https://a.example/u/${token.slice(0, 30)}…`,
    `https://a.example/u/${token.slice(0, 50)}`,
  ])('no part of %s is left', (link) => {
    for (const text of [link, `Go to ${link}`]) {
      const left = String(out(text, []))
      expect(left).toContain('[unsubscribe link]')
      expect(left).not.toMatch(/WyJ|sss|\/u\/|%2Fu%2F/)
    }
    const inHtml = `<a href="${link}">Stop</a> later`
    if (link.includes('sss')) {
      expect(out(inHtml, [])).toMatch(/\[unsubscribe link\]">Stop<\/a> later$/)
    }
  })

  it('leaves the ids tools need, and masks the same value inside customer data', () => {
    const result = redact(
      {
        user_id: email,
        rule_name: `For ${email}`,
        customer_data: { user_id: email },
      },
      [email],
    )
    expect(result).toEqual({
      user_id: email,
      rule_name: 'For ••••.com',
      customer_data: { user_id: '••••.com' },
    })
  })

  it('takes no longer for a text made to be slow', () => {
    const started = performance.now()
    out('WyJ'.repeat(11_000), [phone, email])
    out('http'.repeat(8_000), [phone, email])
    out('98765'.repeat(6_500), [phone, email])
    out('9 ( - '.repeat(5_000), [phone, email])
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it('masks whatever looks like an address in a provider’s words about a channel', () => {
    expect(maskAnyAddress('Domain of ops@acme.example is not verified')).toBe(
      'Domain of ••••mple is not verified',
    )
    expect(maskAnyAddress('Number +1 555 078 3881 is blocked (#131031)')).toBe(
      'Number ••••3881 is blocked (#131031)',
    )
    expect(maskAnyAddress('22 of 25 messages failed in 24 hours.')).toBe(
      '22 of 25 messages failed in 24 hours.',
    )
  })
})
