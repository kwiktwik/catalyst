import { useEffect, useState } from 'react'
import { Button, type ButtonVariant } from './button'

/** Copies text to clipboard when allowed; returns whether it succeeded. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export function CopyButton({
  text,
  label,
  copiedLabel = 'Copied',
  variant = 'primary',
}: {
  text: string
  label: string
  copiedLabel?: string
  variant?: ButtonVariant
}) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Button
      variant={variant}
      onClick={async () => {
        if (await copyToClipboard(text)) setCopied(true)
      }}
    >
      {copied ? copiedLabel : label}
    </Button>
  )
}

/** A prompt or a command to copy. `tall` lets a long one scroll in its own box. */
export function CodeBlock({
  children,
  label,
  tall,
}: {
  children: string
  /** What it is, for a screen reader. */
  label: string
  tall?: boolean
}) {
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so a keyboard must reach it
      tabIndex={0}
      className={`overflow-auto rounded-md bg-code text-on-code ${tall ? 'max-h-96' : ''}`}
    >
      <pre
        className={`px-4 py-3 font-mono text-xs ${tall ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : ''}`}
      >
        {children}
      </pre>
    </section>
  )
}

/** A value as it is stored: wraps, so it never scrolls. */
export function ValueBlock({ children }: { children: string }) {
  return (
    <pre className="rounded-md border border-line bg-page px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
      {children}
    </pre>
  )
}
