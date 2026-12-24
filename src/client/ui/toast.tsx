import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react'

const ToastContext = createContext<(message: string) => void>(() => {})

/** Says for a few seconds that something was done. Errors stay on the screen instead. */
export function useToast(): (message: string) => void {
  return useContext(ToastContext)
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [shown, setShown] = useState<{ message: string } | null>(null)
  const toast = useCallback((message: string) => setShown({ message }), [])
  useEffect(() => {
    if (!shown) return
    const timer = setTimeout(() => setShown(null), 5000)
    return () => clearTimeout(timer)
  }, [shown])
  return (
    <ToastContext value={toast}>
      {children}
      <div
        aria-live="polite"
        className="pointer-events-none fixed inset-x-4 bottom-4 z-30 flex justify-center"
      >
        {shown ? (
          <p className="rounded-md bg-code px-4 py-2 text-on-code shadow-lg [overflow-wrap:anywhere]">
            {shown.message}
          </p>
        ) : null}
      </div>
    </ToastContext>
  )
}
