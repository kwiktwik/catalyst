import { Link } from 'react-router'
import { Button, ButtonLink, Callout, ErrorLine, linkLook } from '../ui'
import {
  pausedNote,
  type Rule,
  rulePath,
  usePauseRule,
  useSwitchRule,
} from './model'

/** Whether the rule is on, what that means for a save, and the button that changes it. */
export function OnOff({
  productId,
  rule,
  dirty,
  onSwitched,
}: {
  productId: string
  rule: Rule
  dirty: boolean
  onSwitched: (from: number, to: number) => void
}) {
  const turn = useSwitchRule(productId, onSwitched)
  const pause = usePauseRule(productId)
  const paused = rule.paused_at !== null
  return (
    <>
      <Callout
        tone={paused ? 'warn' : rule.enabled ? 'good' : 'idle'}
        role="status"
        action={
          <div className="flex flex-wrap gap-2">
            <ButtonLink to={`${rulePath(productId, rule.id)}/test`}>
              Test
            </ButtonLink>
            {rule.enabled ? (
              <Button
                variant="quiet"
                disabled={pause.isPending}
                onClick={() => pause.mutate(rule)}
              >
                {paused ? 'Resume' : 'Pause'}
              </Button>
            ) : null}
            <Button
              // The next step for a rule that is off and saved; Save is it otherwise.
              variant={rule.enabled || dirty ? 'quiet' : 'primary'}
              disabled={turn.isPending || (dirty && !rule.enabled)}
              onClick={() => turn.mutate(rule)}
            >
              {rule.enabled ? 'Turn off' : 'Turn on'}
            </Button>
          </div>
        }
      >
        {paused
          ? `This rule is paused. ${pausedNote}`
          : rule.enabled
            ? 'This rule is on. What you save applies at once.'
            : dirty
              ? 'This rule is off. Save your changes, then turn it on.'
              : 'This rule is off. It sends nothing until you turn it on.'}
      </Callout>
      <ErrorLine message={turn.error?.message} />
      <ErrorLine message={pause.error?.message} />
      {turn.data?.warning ? (
        <Callout tone="warn" role="status">
          {turn.data.warning}
        </Callout>
      ) : null}
    </>
  )
}

/** Why the chosen channel cannot send, and where to put that right. */
export function ChannelNote({
  productId,
  removed,
  none,
  broken,
}: {
  productId: string
  /** The rule's own channel is gone. */
  removed: boolean
  none: boolean
  broken: boolean
}) {
  if (!none && !removed && !broken) return null
  const link = (text: string) => (
    <>
      {' '}
      <Link to={`/products/${productId}/channels`} className={linkLook}>
        {text}
      </Link>
      .
    </>
  )
  return (
    <p className="mt-1 text-sm text-bad">
      {none ? (
        <>
          {removed
            ? 'The channel this rule used was removed, and no other is connected.'
            : 'No channel is connected.'}
          {link('Connect one on Channels')}
        </>
      ) : removed ? (
        'The channel this rule used was removed. Choose another.'
      ) : (
        <>
          This channel has an error and cannot send right now.
          {link('Reconnect it on Channels')}
        </>
      )}
    </p>
  )
}
