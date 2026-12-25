import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Button, Callout, SkeletonRows } from '../ui'
import type { CanvasProps } from './canvas'

/** The switch between the list of steps and the drawing of them, and the drawing, loaded when it is first opened. */

const looks = [
  { id: 'list', label: 'List' },
  { id: 'visual', label: 'Visual' },
] as const

export type Look = (typeof looks)[number]['id']

/** The steps with the settings beside them. The drawing gets more of the width. */
export const sideBySide: Record<Look, string> = {
  list: 'grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)]',
  visual:
    'grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]',
}

const lookKey = 'catalyst.flow-look'

function storedLook(): Look {
  try {
    const stored = localStorage.getItem(lookKey)
    return looks.find((look) => look.id === stored)?.id ?? 'list'
  } catch {
    // No storage in this browser: the list it is.
    return 'list'
  }
}

/** How the person looks at flows, remembered in this browser. */
export function useLook() {
  const [look, setLook] = useState<Look>(storedLook)
  return {
    look,
    choose: (next: Look) => {
      setLook(next)
      try {
        localStorage.setItem(lookKey, next)
      } catch {
        // Then it is only not remembered.
      }
    },
  }
}

export function LookSwitch({
  look,
  onChoose,
}: {
  look: Look
  onChoose: (look: Look) => void
}) {
  return (
    <fieldset className="mb-3 inline-flex rounded-md border border-line-strong bg-card p-0.5">
      <legend className="sr-only">How to show the steps</legend>
      {looks.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          aria-pressed={look === id}
          onClick={() => onChoose(id)}
          className={`rounded-sm px-3 py-1 ${look === id ? 'bg-accent-soft font-medium text-accent' : 'text-muted hover:text-ink'}`}
        >
          {label}
        </button>
      ))}
    </fieldset>
  )
}

export function Visual(props: CanvasProps) {
  const canvas = useQuery({
    queryKey: ['flow-canvas'],
    queryFn: () => import('./canvas'),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    structuralSharing: false,
  })
  if (canvas.data) return <canvas.data.FlowCanvas {...props} />
  if (canvas.isPending) return <SkeletonRows />
  return (
    <Callout
      tone="bad"
      role="alert"
      action={
        <Button
          variant="quiet"
          disabled={canvas.isFetching}
          onClick={() => void canvas.refetch()}
        >
          Try again
        </Button>
      }
    >
      The visual view could not be loaded. The list still works, and reloading
      the page may help.
    </Callout>
  )
}
