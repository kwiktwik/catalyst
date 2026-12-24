import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { nextAgentKeyName } from '../worker/agent-prompt'
import { limits } from '../worker/limits'
import {
  type AgentClient,
  type AgentTask,
  agentClients,
  buildAgentBlock,
  isAgentClient,
} from './agent-block'
import { api, unwrap } from './api'
import {
  Button,
  type ButtonVariant,
  CodeBlock,
  CopyButton,
  copyToClipboard,
  ErrorLine,
  inputLook,
  labelLook,
  linkLook,
  StatusBadge,
  Tabs,
} from './ui'

/** The keys of `/mcp` on the screens: which client a person uses, creating a key, and the block that holds it. */

export function agentsPath(productId: string): string {
  return `/products/${productId}/agents`
}

export function agentKeysQuery(productId: string) {
  return {
    queryKey: ['agent-keys', productId] as const,
    queryFn: () =>
      unwrap(
        api.products[':id']['agent-keys'].$get({ param: { id: productId } }),
      ),
  }
}

const clientKey = 'catalyst.agent-client'

function storedClient(): AgentClient {
  try {
    const stored = localStorage.getItem(clientKey)
    if (isAgentClient(stored)) return stored
  } catch {
    // No storage in this browser: the first tab it is.
  }
  return agentClients[0].id
}

/** The person's coding agent, remembered in this browser. */
export function useAgentClient() {
  const [client, setClient] = useState<AgentClient>(storedClient)
  return {
    client,
    label: agentClients.find((one) => one.id === client)?.label ?? '',
    choose: (next: AgentClient) => {
      setClient(next)
      try {
        localStorage.setItem(clientKey, next)
      } catch {
        // Then it is only not remembered.
      }
    },
  }
}

/** `Claude Code`, or `Claude Code 2` when that name is taken. */
export async function createAgentKey(
  productId: string,
  label: string,
  taken: { name: string }[],
): Promise<string> {
  const { secret } = await unwrap(
    api.products[':id']['agent-keys'].$post({
      param: { id: productId },
      json: { name: nextAgentKeyName(taken, label), access: 'read' },
    }),
  )
  return secret
}

/** Said wherever a key is made. */
export function WhatAgentsRead() {
  return (
    <p className="text-muted">
      The agent’s key only reads: rules, channels, events, messages and people
      of this product. Email addresses, phone numbers and unsubscribe links are
      hidden. User ids and any other personal data in events and traits are not,
      so the agent can read those.
    </p>
  )
}

/** The block for one task, with a tab per client. A key is in it only after the person asked for one. */
export function AgentBlock({
  productId,
  task,
  named,
  variant = 'quiet',
}: {
  productId: string
  task: AgentTask
  /** Let the person name the key. */
  named?: boolean
  /** Of the button that creates a key. */
  variant?: ButtonVariant
}) {
  const queryClient = useQueryClient()
  const { client, label, choose } = useAgentClient()
  const [name, setName] = useState('')
  const [fresh, setFresh] = useState<{
    secret: string
    copied: boolean
  } | null>(null)
  const keys = useQuery(agentKeysQuery(productId))
  const taken = keys.data?.keys ?? []
  const active = taken.filter((key) => !key.revoked_at).length
  const atLimit = active >= limits.activeAgentKeysPerProduct

  const blockWith = (agentKey: string | null) =>
    buildAgentBlock({
      client,
      origin: window.location.origin,
      agentsUrl: `${window.location.origin}${agentsPath(productId)}`,
      agentKey,
      ...task,
    })
  const create = useMutation({
    mutationFn: () => createAgentKey(productId, name.trim() || label, taken),
    onSuccess: async (secret) => {
      setFresh({ secret, copied: await copyToClipboard(blockWith(secret)) })
      setName('')
      await queryClient.invalidateQueries({
        queryKey: agentKeysQuery(productId).queryKey,
      })
    },
  })
  const block = blockWith(fresh?.secret ?? null)

  return (
    <Tabs
      label="Your coding agent"
      tabs={agentClients}
      selected={client}
      onSelect={choose}
    >
      <div className="space-y-3">
        {fresh ? (
          <p role="status">
            <StatusBadge tone="good">
              {fresh.copied ? 'Key created and block copied' : 'Key created'}
            </StatusBadge>{' '}
            <span className="text-muted">
              Key{' '}
              <code className="font-mono">ca_…{fresh.secret.slice(-4)}</code> is
              in the block below. It is shown only once.
            </span>
          </p>
        ) : (
          <>
            <WhatAgentsRead />
            {atLimit ? (
              <p className="text-muted">
                This product has {limits.activeAgentKeysPerProduct} active agent
                keys.{' '}
                <Link to={agentsPath(productId)} className={linkLook}>
                  Revoke one
                </Link>{' '}
                to create another.
              </p>
            ) : null}
            {named ? (
              <label className="block max-w-xs">
                <span className={labelLook}>Key name</span>
                <input
                  value={name}
                  placeholder={label}
                  maxLength={limits.agentKeyName.max}
                  onChange={(event) => setName(event.target.value)}
                  className={inputLook}
                />
              </label>
            ) : null}
          </>
        )}
        <div className="flex flex-wrap gap-2">
          {fresh ? (
            <CopyButton text={block} label="Copy block" variant={variant} />
          ) : (
            <>
              <Button
                variant={variant}
                disabled={atLimit || create.isPending}
                onClick={() => create.mutate()}
              >
                {create.isPending ? 'Creating…' : 'Create key and copy'}
              </Button>
              <CopyButton text={block} label="Copy block" variant="quiet" />
            </>
          )}
        </div>
        <ErrorLine message={create.error?.message} />
        <CodeBlock label="Block for your agent" tall>
          {block}
        </CodeBlock>
      </div>
    </Tabs>
  )
}

/** The block behind a button, on an open event, message or person. */
export function AskAgent({
  productId,
  task,
  heading: Heading = 'h3',
}: {
  productId: string
  task: AgentTask
  heading?: 'h2' | 'h3'
}) {
  const [open, setOpen] = useState(false)
  const [opened, setOpened] = useState(false)
  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Heading
          className={`font-semibold ${Heading === 'h2' ? 'text-base' : ''}`}
        >
          Ask your coding agent
        </Heading>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open)
            setOpened(true)
          }}
          className={linkLook}
        >
          {open ? 'Hide the block' : 'Copy for agent'}
        </button>
      </div>
      {/* Hidden, not removed: a key in it is shown only once. */}
      {opened ? (
        <div hidden={!open}>
          <AgentBlock productId={productId} task={task} />
        </div>
      ) : null}
    </section>
  )
}
