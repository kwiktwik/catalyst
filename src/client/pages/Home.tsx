import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { limits } from '../../worker/limits'
import {
  buildSetupPrompt,
  buildTrackCurl,
  nextAgentKeyName,
} from '../agent-prompt'
import { api, unwrap } from '../api'
import {
  Button,
  ButtonLink,
  CodeBlock,
  CopyButton,
  cardLook,
  copyToClipboard,
  ErrorLine,
  errorFor,
  linkLook,
  PageHeader,
  StatusBadge,
} from '../ui'
import { productKey, useProductId } from './Product'

function StatusRow({
  label,
  detail,
  done,
  to,
  action,
}: {
  label: string
  detail: string
  done: boolean
  to: string
  action: string
}) {
  return (
    <li className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden="true"
          className={`h-2.5 w-2.5 shrink-0 rounded-full ${done ? 'bg-good' : 'bg-line-strong'}`}
        />
        <div className="min-w-0">
          <p className="font-medium">
            {label}
            <span className="sr-only">{done ? ' (done)' : ' (to do)'}</span>
          </p>
          <p className="text-muted">{detail}</p>
        </div>
      </div>
      <Link to={to} className={`shrink-0 ${linkLook}`}>
        {action}
      </Link>
    </li>
  )
}

/** Today's setup screen; the checklist and the daily view replace it. */
export function HomePage() {
  const productId = useProductId()
  const queryClient = useQueryClient()
  const [freshKey, setFreshKey] = useState<string | null>(null)
  const [autoCopied, setAutoCopied] = useState(false)

  const product = useQuery({
    queryKey: productKey(productId),
    queryFn: () =>
      unwrap(api.products[':id'].$get({ param: { id: productId } })),
  })
  const keys = useQuery({
    queryKey: ['keys', productId],
    queryFn: () =>
      unwrap(api.products[':id'].keys.$get({ param: { id: productId } })),
  })
  const eventNames = useQuery({
    queryKey: ['event-names', productId],
    queryFn: () =>
      unwrap(
        api.products[':id']['event-names'].$get({ param: { id: productId } }),
      ),
  })
  const channels = useQuery({
    queryKey: ['channels', productId],
    queryFn: () =>
      unwrap(api.products[':id'].channels.$get({ param: { id: productId } })),
  })
  const kinds = useQuery({
    queryKey: ['channel-kinds'],
    queryFn: () => unwrap(api['channel-kinds'].$get()),
  })
  const rules = useQuery({
    queryKey: ['rules', productId],
    queryFn: () =>
      unwrap(api.products[':id'].rules.$get({ param: { id: productId } })),
  })

  const activeKeys = (keys.data?.keys ?? []).filter((k) => !k.revoked_at)
  const atKeyLimit = activeKeys.length >= limits.activeWriteKeysPerProduct
  const channelList = channels.data?.channels ?? []
  const kindList = kinds.data?.kinds ?? []
  const ruleList = rules.data?.rules ?? []
  const activeRules = ruleList.filter((rule) => rule.enabled)
  const seenEvents = eventNames.data?.event_names ?? []

  const origin = window.location.origin
  const prompt = buildSetupPrompt({
    origin,
    productId,
    productName: product.data?.product.name,
    writeKey: freshKey,
    channels: channelList,
    channelKinds: kindList,
    rules: ruleList,
  })
  const curlCommand = buildTrackCurl(origin, freshKey)

  const createAndCopy = useMutation({
    mutationFn: () =>
      unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: { name: nextAgentKeyName(keys.data?.keys ?? []) },
        }),
      ),
    onSuccess: async ({ secret }) => {
      setFreshKey(secret)
      const fullPrompt = buildSetupPrompt({
        origin,
        productId,
        productName: product.data?.product.name,
        writeKey: secret,
        channels: channelList,
        channelKinds: kindList,
        rules: ruleList,
      })
      const ok = await copyToClipboard(fullPrompt)
      setAutoCopied(ok)
      await queryClient.invalidateQueries({ queryKey: ['keys', productId] })
    },
  })

  const requiredTraits = [
    ...new Set(
      channelList
        .map(
          (channel) =>
            kindList.find((kind) => kind.kind === channel.kind)
              ?.recipientTrait ?? null,
        )
        .filter((trait): trait is string => Boolean(trait)),
    ),
  ]

  return (
    <section className="space-y-6">
      <PageHeader title="Home">
        Copy one prompt into your coding agent. It includes your host, product
        id, write key, and what your channels and rules expect, so your agent
        can wire everything up for you.
      </PageHeader>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:items-start">
        <section className={`${cardLook} min-w-0 space-y-4 p-4 sm:p-6`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-base font-semibold">
                Set up with your agent
              </h2>
              <p className="mt-1 text-muted">
                {freshKey ? (
                  <>
                    {autoCopied
                      ? 'Prompt copied with your new write key'
                      : 'Your setup prompt is ready'}
                    . Key{' '}
                    <code className="font-mono">ck_…{freshKey.slice(-4)}</code>{' '}
                    is in the prompt below. It is shown only once: after you
                    leave or reload, only the last 4 characters remain.
                  </>
                ) : atKeyLimit ? (
                  `This product already has ${limits.activeWriteKeysPerProduct} active keys. Revoke one under Settings → Write keys to create another here, or copy the prompt below.`
                ) : (
                  'Creates a write key and puts it straight inside the prompt, with no separate key setup.'
                )}
              </p>
            </div>
            {freshKey ? (
              <StatusBadge tone="good">Key embedded</StatusBadge>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {freshKey ? (
              <>
                <CopyButton text={prompt} label="Copy prompt" />
                <CopyButton
                  text={freshKey}
                  label="Copy key only"
                  variant="quiet"
                />
                <ButtonLink to={`/products/${productId}/events`}>
                  Open Events
                </ButtonLink>
                <Button
                  variant="quiet"
                  onClick={() => {
                    setFreshKey(null)
                    setAutoCopied(false)
                  }}
                >
                  Done
                </Button>
              </>
            ) : (
              <>
                <Button
                  disabled={atKeyLimit || createAndCopy.isPending}
                  onClick={() => createAndCopy.mutate()}
                >
                  {createAndCopy.isPending
                    ? 'Creating…'
                    : 'Create key & copy prompt'}
                </Button>
                <CopyButton text={prompt} label="Copy prompt" variant="quiet" />
              </>
            )}
          </div>
          <ErrorLine message={errorFor(createAndCopy.error, null)} />
          <CodeBlock label="Prompt for your agent" tall>
            {prompt}
          </CodeBlock>
        </section>

        <div className="min-w-0 space-y-6">
          <section>
            <h2 className="text-base font-semibold">Product status</h2>
            <ul className={`${cardLook} mt-3 divide-y divide-line`}>
              <StatusRow
                label="Write key"
                detail={
                  activeKeys.length > 0
                    ? `${activeKeys.length} active (${activeKeys.length} of ${limits.activeWriteKeysPerProduct})`
                    : 'No active key yet'
                }
                done={activeKeys.length > 0}
                to={`/products/${productId}/settings/keys`}
                action="Manage keys"
              />
              <StatusRow
                label="Events"
                detail={
                  seenEvents.length > 0
                    ? `${seenEvents.length} event ${seenEvents.length === 1 ? 'name' : 'names'} received`
                    : 'Waiting for the first event'
                }
                done={seenEvents.length > 0}
                to={`/products/${productId}/events`}
                action="Open Events"
              />
              <StatusRow
                label="Channels"
                detail={
                  channelList.length > 0
                    ? `${channelList.length} connected${requiredTraits.length > 0 ? ` · needs ${requiredTraits.join(', ')}` : ''}`
                    : 'Connect where to send messages'
                }
                done={channelList.length > 0}
                to={`/products/${productId}/channels`}
                action="Open Channels"
              />
              <StatusRow
                label="Rules"
                detail={
                  activeRules.length > 0
                    ? `${activeRules.length} active ${activeRules.length === 1 ? 'rule' : 'rules'}`
                    : 'Choose which events trigger messages'
                }
                done={activeRules.length > 0}
                to={`/products/${productId}/rules`}
                action="Open Rules"
              />
            </ul>
          </section>

          <section className={`${cardLook} space-y-3 p-4`}>
            <div>
              <h2 className="text-base font-semibold">
                Or send a test event yourself
              </h2>
              <p className="mt-1 text-muted">
                Run this from any shell to check that events arrive.
              </p>
            </div>
            <CodeBlock label="Command to send an event">
              {curlCommand}
            </CodeBlock>
            <CopyButton text={curlCommand} label="Copy call" variant="quiet" />
          </section>
        </div>
      </div>
    </section>
  )
}
