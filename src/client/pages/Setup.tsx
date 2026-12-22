import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { limits } from '../../worker/limits'
import { buildSetupPrompt, buildTrackCurl } from '../agent-prompt'
import { api, unwrap } from '../api'
import {
  Button,
  CopyButton,
  copyToClipboard,
  ErrorLine,
  errorFor,
  nextAgentKeyName,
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
    <li className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden="true"
          className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${done ? 'bg-[#2f6b3a]' : 'bg-[#cfc6b8]'}`}
        />
        <div className="min-w-0">
          <p className="font-medium">{label}</p>
          <p className="text-sm text-[#6d6458]">{detail}</p>
        </div>
      </div>
      <Link
        to={to}
        className="shrink-0 text-sm font-medium underline decoration-[#cfc6b8] underline-offset-2 hover:decoration-[#1c1915]"
      >
        {action}
      </Link>
    </li>
  )
}

export function SetupPage() {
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
      <div>
        <h2 className="font-serif text-2xl">Set up with your agent</h2>
        <p className="mt-1 max-w-3xl text-sm text-[#3f3830]">
          Copy one prompt into your coding agent. It includes your host, product
          id, write key, and what your channels and rules expect — so your agent
          can wire everything up for you.
        </p>
      </div>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem] xl:items-start">
        <div className="space-y-5 rounded-xl border border-[#1c1915] bg-white p-6">
          {freshKey ? (
            <>
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h3 className="font-medium">
                    {autoCopied
                      ? 'Prompt copied with your new write key'
                      : 'Your setup prompt is ready'}
                  </h3>
                  <p className="mt-1 text-sm text-[#3f3830]">
                    Key{' '}
                    <code className="font-mono">ck_…{freshKey.slice(-4)}</code>{' '}
                    is embedded in the prompt below. It is shown only once —
                    after you leave or reload, only the last 4 characters
                    remain.
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-[#dcebdc] px-2.5 py-0.5 text-xs font-medium text-[#2f6b3a]">
                  Key embedded
                </span>
              </div>
              <pre className="max-h-[34rem] overflow-auto whitespace-pre-wrap rounded-md bg-[#1c1915] px-4 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
                {prompt}
              </pre>
              <div className="flex flex-wrap gap-3">
                <CopyButton text={prompt} label="Copy prompt" />
                <CopyButton
                  text={freshKey}
                  label="Copy key only"
                  variant="quiet"
                />
                <Link
                  to={`/products/${productId}/events`}
                  className="rounded-md border border-[#cfc6b8] px-4 py-2 text-sm font-medium hover:bg-[#e8e1d4]"
                >
                  Open Events
                </Link>
                <Button
                  variant="quiet"
                  onClick={() => {
                    setFreshKey(null)
                    setAutoCopied(false)
                  }}
                >
                  Done
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <h3 className="font-medium">
                    Ready to paste into your agent
                  </h3>
                  <p className="mt-1 text-sm text-[#3f3830]">
                    {atKeyLimit
                      ? `This product already has ${limits.activeWriteKeysPerProduct} active keys. Revoke one on Keys to mint a new key here, or copy the prompt below.`
                      : 'Creates a write key and puts it straight inside the prompt — no separate key setup needed.'}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-3">
                  <Button
                    disabled={atKeyLimit || createAndCopy.isPending}
                    onClick={() => createAndCopy.mutate()}
                  >
                    {createAndCopy.isPending
                      ? 'Creating…'
                      : 'Create key & copy prompt'}
                  </Button>
                  <CopyButton
                    text={prompt}
                    label="Copy prompt"
                    variant="quiet"
                  />
                </div>
              </div>
              <ErrorLine message={errorFor(createAndCopy.error, null)} />
              <pre className="max-h-[34rem] overflow-auto whitespace-pre-wrap rounded-md bg-[#1c1915] px-4 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
                {prompt}
              </pre>
            </>
          )}
        </div>

        <div className="space-y-6 xl:sticky xl:top-20">
          <div>
            <h3 className="font-medium">Product status</h3>
            <ul className="mt-3 divide-y divide-[#ddd4c5] rounded-xl border border-[#ddd4c5] bg-white/70">
              <StatusRow
                label="Write key"
                detail={
                  activeKeys.length > 0
                    ? `${activeKeys.length} active (${activeKeys.length} of ${limits.activeWriteKeysPerProduct})`
                    : 'No active key yet — click Create key & copy prompt'
                }
                done={activeKeys.length > 0}
                to={`/products/${productId}/keys`}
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
          </div>

          <div className="space-y-3 rounded-xl border border-[#ddd4c5] bg-white/70 p-5">
            <div>
              <h3 className="text-sm font-medium text-[#1c1915]">
                Or send a test event yourself
              </h3>
              <p className="mt-1 text-xs text-[#6d6458]">
                Run this from any shell to verify ingest in seconds.
              </p>
            </div>
            <pre className="overflow-x-auto rounded-md bg-[#1c1915] px-3 py-3 font-mono text-xs leading-relaxed text-[#f3efe6]">
              {curlCommand}
            </pre>
            <CopyButton text={curlCommand} label="Copy call" variant="quiet" />
          </div>
        </div>
      </div>
    </section>
  )
}
