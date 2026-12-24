import { useMutation, useQuery } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { useNavigate } from 'react-router'
import { api, unwrap } from '../api'
import { ConfirmDialog, inputLook, labelLook, useToast } from '../ui'
import type { Autosave } from './autosave'
import { flowPath } from './model'

/** "Copy to another product": asks which one, and opens the copy there. */
export function useCopyFlow({
  productId,
  flowId,
  name,
  auto,
}: {
  productId: string
  flowId: string
  name: string
  auto: Autosave
}) {
  const navigate = useNavigate()
  const toast = useToast()
  const [chosen, setChosen] = useState<string | null>(null)
  const list = useQuery({
    // As the page Products has it.
    queryKey: ['products'],
    queryFn: () => unwrap(api.products.$get()),
  })
  const others = (list.data?.products ?? []).filter(
    (product) => product.id !== productId,
  )
  const copy = useMutation({
    mutationFn: async (target: string) => {
      // What went wrong is said where the flow says that it is saved.
      if (!(await auto.flush())) return null
      return unwrap(
        api.products[':id'].flows[':flowId'].copy.$post({
          param: { id: productId, flowId },
          json: { product_id: target },
        }),
      )
    },
    onSuccess: (made) => {
      if (!made) return
      toast(`Copied to ${made.product.name}`)
      navigate(flowPath(made.product.id, made.flow.id))
    },
  })
  const dialog: ReactNode =
    chosen === null ? null : (
      <ConfirmDialog
        question={{
          title: `Copy "${name}" to another product?`,
          body: 'The copy is a draft. Its messages come along; choose their channels there, because each product has its own.',
          confirm: 'Copy',
        }}
        onAnswer={(yes) => {
          setChosen(null)
          if (yes) copy.mutate(chosen)
        }}
      >
        <div className="pt-2">
          <label htmlFor="copy-to" className={labelLook}>
            Product
          </label>
          <select
            id="copy-to"
            className={inputLook}
            value={chosen}
            onChange={(event) => setChosen(event.target.value)}
          >
            {others.map((product) => (
              <option key={product.id} value={product.id}>
                {product.name}
              </option>
            ))}
          </select>
        </div>
      </ConfirmDialog>
    )
  return {
    dialog,
    error: copy.error,
    item: {
      label: 'Copy to another product',
      note: others.length === 0 ? 'This account has one product' : undefined,
      disabled: others.length === 0 || copy.isPending,
      onSelect: () => setChosen(others[0]?.id ?? null),
    },
  }
}
