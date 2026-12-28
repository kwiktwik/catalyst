import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { Link } from 'react-router'
import { nextAgentKeyName } from '../worker/agent-prompt'
import { limits } from '../worker/limits'
import {
  type AgentClient,
  type AgentTask,
  agentClients,
  buildAgentBlock,
  isAgentClient,
  type TaskAccess,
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
  SkeletonRows,
  StatusBadge,
  Tabs,
  useToast,
} from './ui'

/** Who may use `/mcp`, on the screens: which client a person uses, creating a key, and the block that holds it. */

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

/** Not revoked, and a sign-in has not run out. */
export function isActiveAgent(key: {
  revoked_at: string | null
  expires_at: string | null
}): boolean {
  return (
    !key.revoked_at &&
    (key.expires_at === null || Date.parse(key.expires_at) > Date.now())
  )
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
  access: TaskAccess,
): Promise<string> {
  const { secret } = await unwrap(
    api.products[':id']['agent-keys'].$post({
      param: { id: productId },
      json: { name: nextAgentKeyName(taken, label), access },
    }),
  )
  return secret
}

/** Said wherever a key is made. */
export function WhatAgentsRead({ access }: { access: TaskAccess }) {
  return (
    <p className="text-muted">
      {access === 'build'
        ? 'The agent’s key reads this product and sets it up: it writes rules that are off, and turns rules off. What sends real messages or deletes something waits until you approve it here. '
        : 'The agent’s key only reads: rules, channels, events, messages and people of this product. '}
      Email addresses, phone numbers and unsubscribe links are hidden. User ids
      and any other personal data in events and traits are not, so the agent can
      read those, unless you list them under Sensitive values in Settings.
    </p>
  )
}

const accessLabels: { id: TaskAccess; label: string }[] = [
  { id: 'read', label: 'Read: look and explain' },
  { id: 'build', label: 'Build: also set things up' },
]

function AccessChoice({
  access,
  onChoose,
}: {
  access: TaskAccess
  onChoose: (access: TaskAccess) => void
}) {
  const name = useId()
  return (
    <fieldset>
      <legend className={labelLook}>What the agent may do</legend>
      <div className="mt-1 flex flex-wrap gap-x-6 gap-y-1">
        {accessLabels.map((option) => (
          <label key={option.id} className="flex items-center gap-2">
            <input
              type="radio"
              name={name}
              checked={access === option.id}
              onChange={() => onChoose(option.id)}
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

/** For a menu: copies the block of a task without a key, for the client the person uses. */
export function useCopyBlock(productId: string) {
  const toast = useToast()
  const agents = useQuery(agentKeysQuery(productId))
  return async (task: AgentTask) => {
    const { origin } = window.location
    const block = buildAgentBlock({
      client: storedClient(),
      origin,
      productId,
      agentsUrl: `${origin}${agentsPath(productId)}`,
      signIn: agents.data?.sign_in ?? false,
      agentKey: null,
      ...task,
    })
    toast(
      (await copyToClipboard(block))
        ? 'Copied for your agent'
        : 'Your browser did not allow the copy',
    )
  }
}

/**
 * The block for one task, with a tab per client. Where agents can sign in with
 * the browser it holds the address alone. A key is in it only after the person
 * asked for one.
 */
export function AgentBlock({
  productId,
  task,
  named,
  variant = 'quiet',
}: {
  productId: string
  task: AgentTask
  /** Let the person name the key and choose what it may do. */
  named?: boolean
  /** Of the button that creates a key. */
  variant?: ButtonVariant
}) {
  const queryClient = useQueryClient()
  const { client, label, choose } = useAgentClient()
  const [name, setName] = useState('')
  const [access, setAccess] = useState<TaskAccess>(task.access)
  const [fresh, setFresh] = useState<{
    secret: string
    copied: boolean
  } | null>(null)
  const keys = useQuery(agentKeysQuery(productId))
  const taken = keys.data?.keys ?? []
  const active = taken.filter(isActiveAgent).length
  const atLimit = active >= limits.activeAgentKeysPerProduct

  const canSignIn = keys.data?.sign_in ?? false
  const [withKey, setWithKey] = useState(false)
  const signIn = canSignIn && !withKey

  const blockWith = (agentKey: string | null) =>
    buildAgentBlock({
      client,
      origin: window.location.origin,
      productId,
      signIn,
      agentsUrl: `${window.location.origin}${agentsPath(productId)}`,
      agentKey,
      ...task,
      access: signIn ? task.access : access,
    })
  const create = useMutation({
    mutationFn: () =>
      createAgentKey(productId, name.trim() || label, taken, access),
    onSuccess: async (secret) => {
      setFresh({ secret, copied: await copyToClipboard(blockWith(secret)) })
      setName('')
      await queryClient.invalidateQueries({
        queryKey: agentKeysQuery(productId).queryKey,
      })
    },
  })
  const block = blockWith(fresh?.secret ?? null)

  // Which of the two blocks it is depends on the answer.
  if (keys.isPending) return <SkeletonRows />
  return (
    <Tabs
      label="Your coding agent"
      tabs={agentClients}
      selected={client}
      onSelect={choose}
    >
      <div className="space-y-3">
        {signIn ? (
          <p className="text-muted">
            Your agent opens Catalyst in your browser. There you choose the
            product and whether the agent may read or also build. There is no
            key to copy.
          </p>
        ) : fresh ? (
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
            {named ? (
              <AccessChoice access={access} onChoose={setAccess} />
            ) : null}
            <WhatAgentsRead access={access} />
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
          {signIn || fresh ? (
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
          {canSignIn && !fresh ? (
            <Button variant="quiet" onClick={() => setWithKey(!withKey)}>
              {withKey ? 'Sign in with the browser' : 'Use a key instead'}
            </Button>
          ) : null}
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
