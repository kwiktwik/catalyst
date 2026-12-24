import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Button } from './button'

/**
 * A native modal `<dialog>`: the browser keeps focus inside, makes the page
 * behind it inert, closes on Escape and gives focus back.
 */
function Modal({
  labelledBy,
  describedBy,
  role,
  className,
  onClose,
  children,
}: {
  labelledBy: string
  describedBy?: string
  role?: 'alertdialog'
  className: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  // A layout effect, so it closes while still in the page and focus returns.
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape is the key for a click outside
    <dialog
      ref={ref}
      role={role}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      className={className}
      onCancel={(event) => {
        // A nested popover or file input sends its own cancel up here.
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        onClose()
      }}
      onClose={() => {
        // The browser closed it itself. Strict mode's remount finds it open.
        if (!ref.current?.open) onClose()
      }}
      onClick={(event) => {
        // The content fills the dialog, so only the backdrop is the target.
        if (event.target === event.currentTarget) onClose()
      }}
    >
      {children}
    </dialog>
  )
}

/** Details from the right; the whole screen on a phone. */
export function Drawer({
  title,
  onClose,
  children,
}: {
  title: ReactNode
  onClose: () => void
  children: ReactNode
}) {
  const id = useId()
  return (
    <Modal
      labelledBy={id}
      onClose={onClose}
      className="m-0 ml-auto h-dvh max-h-none w-full max-w-none overflow-y-auto bg-card text-ink sm:max-w-drawer sm:border-l sm:border-line"
    >
      <div className="min-h-full">
        <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-line bg-card px-4 py-3 sm:px-6">
          <h2
            id={id}
            className="min-w-0 pt-0.5 text-base font-semibold [overflow-wrap:anywhere]"
          >
            {title}
          </h2>
          <Button variant="quiet" onClick={onClose}>
            Close
          </Button>
        </div>
        <div className="space-y-4 px-4 py-4 sm:px-6">{children}</div>
      </div>
    </Modal>
  )
}

export type Question = {
  /** The question itself, like `Delete "Welcome"?`. */
  title: string
  /** What happens then. */
  body: string
  /** The button that does it, like "Delete". */
  confirm: string
  /** The button that does not; "Cancel" when left out. */
  cancel?: string
}

/** The question itself. Use it through `useConfirm`, unless the router holds the answer. */
export function ConfirmDialog({
  question,
  onAnswer,
  children,
}: {
  question: Question
  onAnswer: (yes: boolean) => void
  /** What the person chooses besides yes or no. */
  children?: ReactNode
}) {
  const titleId = useId()
  const bodyId = useId()
  return (
    <Modal
      role="alertdialog"
      labelledBy={titleId}
      describedBy={bodyId}
      onClose={() => onAnswer(false)}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border border-line bg-card text-ink"
    >
      <div className="space-y-2 p-6">
        <h2
          id={titleId}
          className="text-base font-semibold [overflow-wrap:anywhere]"
        >
          {question.title}
        </h2>
        <p id={bodyId} className="text-muted">
          {question.body}
        </p>
        {children}
        {/* Cancel is first, so it has the focus when this opens. */}
        <div className="flex flex-wrap justify-end gap-2 pt-4">
          <Button variant="quiet" onClick={() => onAnswer(false)}>
            {question.cancel ?? 'Cancel'}
          </Button>
          <Button onClick={() => onAnswer(true)}>{question.confirm}</Button>
        </div>
      </div>
    </Modal>
  )
}

type Ask = (question: Question) => Promise<boolean>

const ConfirmContext = createContext<Ask>(() => Promise.resolve(false))

/** `if (await confirm({ … })) remove.mutate()` */
export function useConfirm(): Ask {
  return useContext(ConfirmContext)
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [asked, setAsked] = useState<
    (Question & { answer: (yes: boolean) => void }) | null
  >(null)
  const ask = useCallback<Ask>(
    (question) =>
      new Promise((resolve) => {
        setAsked({
          ...question,
          answer: (yes) => {
            setAsked(null)
            resolve(yes)
          },
        })
      }),
    [],
  )
  // Back leaves the screen the question was about.
  useEffect(() => {
    if (!asked) return
    const leave = () => asked.answer(false)
    window.addEventListener('popstate', leave)
    return () => window.removeEventListener('popstate', leave)
  }, [asked])
  return (
    <ConfirmContext value={ask}>
      {children}
      {asked ? (
        <ConfirmDialog question={asked} onAnswer={asked.answer} />
      ) : null}
    </ConfirmContext>
  )
}
