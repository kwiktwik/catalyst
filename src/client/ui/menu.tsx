import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { Link } from 'react-router'
import { buttonLook } from './button'

export type MenuItem = {
  key?: string
  label: string
  /** Why it is off, or more about it. */
  note?: string
  disabled?: boolean
  current?: boolean
} & ({ to: string } | { onSelect: () => void })

/** `w-60`, to keep the menu inside the screen. */
const menuWidth = 240

const itemLook =
  'block w-full rounded-sm px-3 py-2 text-left text-sm [overflow-wrap:anywhere] hover:bg-subtle focus-visible:bg-subtle aria-disabled:text-muted aria-[current]:font-semibold'

/** A button that opens a list of actions or places. Arrow keys move, Escape closes. */
export function Menu({
  label,
  trigger,
  triggerLook,
  align = 'end',
  items,
}: {
  /** What the button says to a screen reader. */
  label: string
  trigger: ReactNode
  triggerLook: string
  align?: 'start' | 'end'
  items: MenuItem[]
}) {
  const id = useId()
  const button = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [place, setPlace] = useState<CSSProperties>({})

  const close = () => list.current?.hidePopover()
  const choices = () => [
    ...(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []),
  ]

  // It hangs from the button in the top layer, so a scroll would part them.
  useEffect(() => {
    if (!open) return
    const onScroll = (event: Event) => {
      if (event.target !== list.current) list.current?.hidePopover()
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [open])

  return (
    <>
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        popoverTarget={id}
        className={triggerLook}
      >
        {trigger}
      </button>
      <div
        ref={list}
        id={id}
        popover="auto"
        role="menu"
        aria-label={label}
        style={place}
        // On the flow canvas, a press or a scroll in here does not move the drawing.
        className="nopan nowheel fixed inset-auto m-0 max-h-80 w-60 overflow-y-auto rounded-md border border-line bg-card p-1 text-ink shadow-lg"
        onBeforeToggle={(event) => {
          if (event.newState !== 'open' || !button.current) return
          const at = button.current.getBoundingClientRect()
          const screen = document.documentElement.clientWidth
          const wanted = align === 'start' ? at.left : at.right - menuWidth
          const left = Math.max(8, Math.min(wanted, screen - menuWidth - 8))
          setPlace(
            window.innerHeight - at.bottom < 240 && at.top > 240
              ? { left, bottom: window.innerHeight - at.top + 4 }
              : { left, top: at.bottom + 4 },
          )
        }}
        onToggle={(event) => {
          setOpen(event.newState === 'open')
          if (event.newState === 'open') {
            choices()[0]?.focus({ preventScroll: true })
          }
        }}
        onKeyDown={(event) => {
          const all = choices()
          const at = all.indexOf(document.activeElement as HTMLElement)
          const next = {
            ArrowDown: (at + 1) % all.length,
            ArrowUp: (at - 1 + all.length) % all.length,
            Home: 0,
            End: all.length - 1,
          }[event.key]
          if (next !== undefined) {
            event.preventDefault()
            all[next]?.focus()
          } else if (event.key === 'Tab') {
            close()
          }
        }}
      >
        {items.map((item) => {
          const text = (
            <>
              {item.label}
              {item.note ? (
                <span className="block text-xs font-normal text-muted">
                  {item.note}
                </span>
              ) : null}
            </>
          )
          return 'to' in item ? (
            <Link
              key={item.key ?? item.label}
              to={item.to}
              role="menuitem"
              tabIndex={-1}
              aria-current={item.current ? 'true' : undefined}
              onClick={close}
              className={itemLook}
            >
              {text}
            </Link>
          ) : (
            <button
              key={item.key ?? item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              aria-disabled={item.disabled ? true : undefined}
              onClick={() => {
                if (item.disabled) return
                close()
                item.onSelect()
              }}
              className={itemLook}
            >
              {text}
            </button>
          )
        })}
      </div>
    </>
  )
}

/** The `⋯` at the end of a row: every action but the visible one. */
export function RowMenu({ of, items }: { of: string; items: MenuItem[] }) {
  return (
    <Menu
      label={`More for ${of}`}
      trigger={
        // Drawn, because not every font has a ⋯ in the middle of the line.
        <svg
          aria-hidden="true"
          viewBox="0 0 16 20"
          className="h-5 w-4 fill-current"
        >
          <circle cx="2.5" cy="10" r="1.5" />
          <circle cx="8" cy="10" r="1.5" />
          <circle cx="13.5" cy="10" r="1.5" />
        </svg>
      }
      triggerLook={buttonLook('quiet')}
      items={items}
    />
  )
}
