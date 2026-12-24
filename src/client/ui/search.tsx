import { useEffect, useRef, useState } from 'react'
import { inputLook, labelLook } from './form'

/** A text filter that applies by itself, a moment after the typing stops. */
export function SearchField({
  label,
  value,
  onSearch,
  look = 'w-full sm:w-52',
}: {
  label: string
  /** What is applied now, from the address. */
  value: string
  onSearch: (value: string) => void
  /** Width classes. */
  look?: string
}) {
  const [text, setText] = useState(value)
  const applied = useRef(value)
  const search = useRef(onSearch)
  search.current = onSearch

  // Changed elsewhere, by Clear or Back.
  useEffect(() => {
    if (value === applied.current) return
    applied.current = value
    setText(value)
  }, [value])

  useEffect(() => {
    const next = text.trim()
    if (next === applied.current) return
    const timer = setTimeout(() => {
      applied.current = next
      search.current(next)
    }, 300)
    return () => clearTimeout(timer)
  }, [text])

  return (
    <label className={look}>
      <span className={labelLook}>{label}</span>
      <input
        type="search"
        value={text}
        onChange={(event) => setText(event.target.value)}
        className={`${inputLook} font-mono`}
      />
    </label>
  )
}
