import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  buildSetupPrompt,
  buildTrackCurl,
  nextAgentKeyName,
} from '../../worker/agent-prompt'
import { limits } from '../../worker/limits'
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
  const promptWith = (writeKey: string | null) =>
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
    mutationFn: () =>
      unwrap(
        api.products[':id'].keys.$post({
          param: { id: productId },
          json: { name: nextAgentKeyName(keys.data?.keys ?? []) },
        }),
      ),
    onSuccess: async ({ secret }) => {
      setFreshKey(secret)
      setAutoCopied(await copyToClipboard(promptWith(secret)))
      await queryClient.invalidateQueries({ queryKey: ['keys', productId] })
    },
  })
  const active = (keys.data?.keys ?? []).filter((key) => !key.revoked_at).length
  return {
    freshKey,
    autoCopied,
    prompt: promptWith(freshKey),
    curl: buildTrackCurl(origin, freshKey),
    atKeyLimit: active >= limits.activeWriteKeysPerProduct,
    create,
  }
}

export type SetupPrompt = ReturnType<typeof useSetupPrompt>
