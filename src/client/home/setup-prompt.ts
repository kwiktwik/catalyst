import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  buildSetupPrompt,
  buildTrackCurl,
  nextAgentKeyName,
} from '../../worker/agent-prompt'
import { limits } from '../../worker/limits'
import { buildAgentBlock, connectAppTask } from '../agent-block'
import {
  agentKeysQuery,
  agentsPath,
  createAgentKey,
  useAgentClient,
} from '../agent-key'
import { api, unwrap } from '../api'
import { productKey } from '../pages/Product'
import { channelsQuery, kindsQuery, rulesQuery } from '../rules/model'
import { copyToClipboard } from '../ui'

/**
 * The prompt that sets an app up, and the write key inside it. Home holds this
 * above its steps: a new key is shown only once, and the step it is on closes
 * when the first event arrives.
 */
export function useSetupPrompt(productId: string) {
  const queryClient = useQueryClient()
  const [freshKey, setFreshKey] = useState<string | null>(null)
  const [freshAgentKey, setFreshAgentKey] = useState<string | null>(null)
  const agent = useAgentClient()
  const agentKeys = useQuery(agentKeysQuery(productId))
  const signIn = agentKeys.data?.sign_in ?? false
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
  const channels = useQuery(channelsQuery(productId))
  const kinds = useQuery(kindsQuery)
  const rules = useQuery(rulesQuery(productId))

  const origin = window.location.origin
  const promptWith = (writeKey: string | null, agentKey: string | null) =>
    buildAgentBlock({
      client: agent.client,
      origin,
      productId,
      signIn,
      agentsUrl: `${origin}${agentsPath(productId)}`,
      agentKey,
      ...connectAppTask(setupWith(writeKey), productId),
    })
  const setupWith = (writeKey: string | null) =>
    buildSetupPrompt({
      origin,
      productId,
      productName: product.data?.product.name,
      writeKey,
      channels: channels.data?.channels ?? [],
      channelKinds: kinds.data?.kinds ?? [],
      rules: rules.data?.rules ?? [],
    })

  const create = useMutation({
    mutationFn: async () => {
      const { secret } = await unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: {
            name: nextAgentKeyName(keys.data?.keys ?? []),
            scope: 'full',
          },
        }),
      )
      // Shown only once, so nothing after this may lose it.
      setFreshKey(secret)
      if (signIn) return { secret, agentKey: null }
      // The app can be wired up without it, so the step goes on when there is none.
      const agentKey = await createAgentKey(
        productId,
        agent.label,
        agentKeys.data?.keys ?? [],
        // The next steps write a channel link, a rule and its test.
        'build',
      ).catch(() => null)
      setFreshAgentKey(agentKey)
      return { secret, agentKey }
    },
    onSuccess: async ({ secret, agentKey }) => {
      setAutoCopied(await copyToClipboard(promptWith(secret, agentKey)))
      await Promise.all(
        [['keys', productId], agentKeysQuery(productId).queryKey].map(
          (queryKey) => queryClient.invalidateQueries({ queryKey }),
        ),
      )
    },
  })
  const active = (keys.data?.keys ?? []).filter((key) => !key.revoked_at).length
  return {
    freshKey,
    /** Creating the write key worked and the agent key did not. */
    noAgentKey: create.isSuccess && !signIn && freshAgentKey === null,
    /** The agent signs in with the browser, so the prompt holds the write key only. */
    signIn,
    agent,
    autoCopied,
    prompt: promptWith(freshKey, freshAgentKey),
    curl: buildTrackCurl(origin, freshKey),
    atKeyLimit: active >= limits.activeWriteKeysPerProduct,
    create,
  }
}

export type SetupPrompt = ReturnType<typeof useSetupPrompt>
