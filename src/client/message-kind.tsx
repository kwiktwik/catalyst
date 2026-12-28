import { kindWords } from './differences'
import { ErrorLine, labelLook } from './ui'

/** Marketing or Transactional, for one message (docs/UNSUBSCRIBE.md, "Kind of message"). */

const kinds = [
  {
    transactional: false,
    note: 'An offer, news or a reminder. Nobody who unsubscribed gets it, and an email has an unsubscribe link.',
  },
  {
    transactional: true,
    note: 'Something the person waits for, like an order confirmation. An unsubscribe from marketing does not stop it, and it has no unsubscribe link.',
  },
]

export function MessageKindInput({
  transactional,
  onChange,
  error,
}: {
  transactional: boolean
  onChange: (transactional: boolean) => void
  error: string | undefined
}) {
  return (
    <fieldset>
      <legend className={labelLook}>Kind of message</legend>
      <div className="mt-1 space-y-2">
        {kinds.map((kind) => {
          const name = kindWords(kind.transactional)
          const id = `field-transactional-${name.toLowerCase()}`
          return (
            <div key={name} className="flex items-start gap-2">
              <input
                type="radio"
                id={id}
                name="transactional"
                className="mt-1"
                checked={transactional === kind.transactional}
                aria-describedby={`${id}-note`}
                onChange={() => onChange(kind.transactional)}
              />
              <div>
                <label htmlFor={id}>{name}</label>
                <p id={`${id}-note`} className="text-xs text-muted">
                  {kind.note}
                </p>
              </div>
            </div>
          )
        })}
      </div>
      <ErrorLine message={error} />
    </fieldset>
  )
}
