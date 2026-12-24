import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import { flowPath, flowsKey } from '../flows/model'

/** "Convert to flow": makes the draft, or finds the one there is, and opens it. The rule goes on as it is. */
export function useConvertRule(productId: string) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  return useMutation({
    mutationFn: (ruleId: string) =>
      unwrap(
        api.products[':id'].rules[':ruleId'].convert.$post({
          param: { id: productId, ruleId },
        }),
      ),
    onSuccess: ({ flow }) => {
      navigate(flowPath(productId, flow.id))
      return queryClient.invalidateQueries({ queryKey: flowsKey(productId) })
    },
  })
}

/** One rule by its id, also one that is a flow now and in no list. */
export function useRuleById(
  productId: string,
  ruleId: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['rule', productId, ruleId],
    queryFn: () =>
      unwrap(
        api.products[':id'].rules[':ruleId'].$get({
          param: { id: productId, ruleId },
        }),
      ),
    enabled,
    retry: false,
  })
}
