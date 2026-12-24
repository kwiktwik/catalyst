import { useEffect } from 'react'
import { useBlocker } from 'react-router'
import { ConfirmDialog, type Question } from './ui'

export const leaveQuestion: Question = {
  title: 'Leave without saving?',
  body: 'What you changed here will be lost.',
  confirm: 'Leave',
  cancel: 'Keep editing',
}

let unsaved = false

/** An editor on the screen has unsaved changes. For what leaves it without a change of address, like Log out. */
export function hasUnsavedChanges(): boolean {
  return unsaved
}

/**
 * Every editor renders this. While `dirty`, a link, Back and Forward ask first
 * with our own question; closing or reloading the tab asks with the browser's.
 *
 * An editor that leaves by itself after a save sets `dirty` to false in
 * `flushSync` before it navigates, or its own navigation is asked about.
 */
export function UnsavedGuard({ dirty }: { dirty: boolean }) {
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && currentLocation.pathname !== nextLocation.pathname,
  )
  useEffect(() => {
    if (!dirty) return
    const ask = (event: BeforeUnloadEvent) => event.preventDefault()
    unsaved = true
    window.addEventListener('beforeunload', ask)
    return () => {
      unsaved = false
      window.removeEventListener('beforeunload', ask)
    }
  }, [dirty])
  if (blocker.state !== 'blocked') return null
  return (
    <ConfirmDialog
      question={leaveQuestion}
      onAnswer={(leave) => (leave ? blocker.proceed() : blocker.reset())}
    />
  )
}
