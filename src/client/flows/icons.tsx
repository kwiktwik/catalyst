import type { ReactNode } from 'react'

/** One small drawing per kind of step. Its text says the same, so a screen reader skips it. */
const drawings = {
  start: <path d="M9 1.5 3.5 9H8l-1 5.5L12.5 7H8z" />,
  wait: (
    <>
      <circle cx="8" cy="8" r="6" />
      <path d="M8 4.5V8l2.5 1.5" />
    </>
  ),
  message: (
    <>
      <rect x="1.5" y="3.5" width="13" height="9" rx="1" />
      <path d="m2 4.5 6 4.5 6-4.5" />
    </>
  ),
  condition: <path d="M8 14.5V9M8 9 3.5 3.5M8 9l4.5-5.5M3 6V3h3M10 3h3v3" />,
  end: <rect x="3.5" y="3.5" width="9" height="9" rx="1" />,
  exit: <path d="M6.5 2.5h-4v11h4M6 8h8M11 5l3 3-3 3" />,
} satisfies Record<string, ReactNode>

export type Icon = keyof typeof drawings

export function StepIcon({ icon }: { icon: Icon }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="mt-0.5 h-4 w-4 shrink-0 fill-none stroke-current stroke-[1.5] text-muted"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      {drawings[icon]}
    </svg>
  )
}
