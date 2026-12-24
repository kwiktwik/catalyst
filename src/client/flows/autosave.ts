import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { FlowDraft } from '../../worker/flows/definition'
import { isSame } from '../../worker/flows/same'
import type { LastChange } from '../../worker/services/changes'
import { api, unwrap } from '../api'
import { conflictOf } from '../changes'
import { type Flow, flowQuery } from './model'

type Form = { name: string; draft: FlowDraft }

/** A save starts this long after the last change, and at the latest this long after the first. */
const quietMs = 600
const latestMs = 1200

const formOf = ({ name, draft }: Flow): Form => ({ name, draft })

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Something went wrong.')
}

/**
 * The flow as the builder shows it, which saves itself. `flow` is what the
 * server said last: it is read again every few seconds.
 *
 * Everything that raises the flow's revision goes through one line, a request
 * at a time, so a save never meets the person's own publish as someone else's
 * change.
 */
export function useAutosave(productId: string, flow: Flow) {
  const queryClient = useQueryClient()
  const [form, setForm] = useState(() => formOf(flow))
  const [saved, setSaved] = useState(form)
  const [base, setBase] = useState(flow.revision)
  const [error, setError] = useState<Error | null>(null)
  const [saving, setSaving] = useState(false)
  const [busy, setBusy] = useState(0)
  /** Rises when the form was filled in anew, so inputs that keep their own text start again. */
  const [fills, setFills] = useState(0)
  /** Who changed what is on the screen while it was open, until the person has seen it. */
  const [changedBy, setChangedBy] = useState<LastChange | null>(null)
  // The same as the state, for what runs between two renders.
  const now = useRef({ form, saved, base })
  const line = useRef<Promise<unknown>>(Promise.resolve())
  const dirtySince = useRef<number | null>(null)

  const isDirty = () =>
    JSON.stringify(now.current.form) !== JSON.stringify(now.current.saved)
  const dirty = JSON.stringify(form) !== JSON.stringify(saved)

  function change(next: (form: Form) => Form) {
    now.current.form = next(now.current.form)
    setForm(now.current.form)
  }

  function keepSaved(next: Form) {
    now.current.saved = next
    setSaved(next)
  }

  /** What the server answered is what everything after it starts from. */
  async function keep(answered: Flow) {
    now.current.base = answered.revision
    setBase(answered.revision)
    const { queryKey } = flowQuery(productId, answered.id)
    // An answer still on its way may be older than this one.
    await queryClient.cancelQueries({ queryKey })
    queryClient.setQueryData(queryKey, answered)
  }

  function inLine<T>(job: () => Promise<T>): Promise<T> {
    setBusy((count) => count + 1)
    const run = line.current.then(job).finally(() => {
      setBusy((count) => count - 1)
    })
    line.current = run.catch(() => {})
    return run
  }

  /** Whether what was on the screen when it began is stored now. */
  async function save(): Promise<boolean> {
    if (!isDirty()) return true
    const sent = now.current.form
    dirtySince.current = null
    setSaving(true)
    try {
      const { flow: answered } = await unwrap(
        api.products[':id'].flows[':flowId'].$patch({
          param: { id: productId, flowId: flow.id },
          json: { ...sent, revision: now.current.base },
        }),
      )
      keepSaved(sent)
      await keep(answered as Flow)
      setError(null)
      return true
    } catch (problem) {
      setError(asError(problem))
      return false
    } finally {
      setSaving(false)
    }
  }

  /** Saves until nothing is left to save. */
  async function saveAll(): Promise<boolean> {
    while (isDirty()) {
      if (!(await save())) return false
    }
    return true
  }

  const conflict = conflictOf(error) !== null
  const later = useRef(() => {})
  useEffect(() => {
    later.current = () => void inLine(save)
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: every change of the form starts the quiet time again
  useEffect(() => {
    // Two people's work: nothing is saved until the person has chosen.
    if (!dirty || conflict) {
      dirtySince.current = null
      return
    }
    dirtySince.current ??= Date.now()
    const left = dirtySince.current + latestMs - Date.now()
    const timer = setTimeout(
      () => later.current(),
      Math.max(0, Math.min(quietMs, left)),
    )
    return () => clearTimeout(timer)
  }, [form, dirty, conflict])

  function load(theirs: Flow) {
    now.current = {
      form: formOf(theirs),
      saved: formOf(theirs),
      base: theirs.revision,
    }
    setForm(now.current.form)
    setSaved(now.current.saved)
    setBase(theirs.revision)
    setError(null)
    setFills((count) => count + 1)
  }

  // Someone else changed it and nothing was typed here: show theirs.
  const outdated = flow.revision > base && !dirty && busy === 0
  const show = useRef(load)
  useEffect(() => {
    show.current = (theirs) => {
      if (isDirty()) return
      // Only the status or who is inside may be new.
      if (theirs.last_change && !isSame(formOf(theirs), now.current.form)) {
        setChangedBy(theirs.last_change)
      }
      load(theirs)
    }
  })
  useEffect(() => {
    // Something may have been typed since the page was drawn: the next save finds out.
    if (outdated) show.current(flow)
  }, [outdated, flow])

  return {
    ...form,
    /** The stored revision that is on the screen, while nothing is unsaved. */
    revision: base,
    dirty,
    saving,
    error,
    fills,
    changedBy,
    seen: () => setChangedBy(null),
    change,
    load,
    flush: () => inLine(saveAll),
    /** "Keep mine": over `revision`, someone else's. */
    keepMine: (revision: number) => {
      now.current.base = revision
      setBase(revision)
      setError(null)
      return inLine(saveAll)
    },
    /** The stored revision at this moment, for what runs after a `flush`. */
    stored: () => now.current.base,
    /** Publish, turn off: a request that answers with the flow. */
    act: (request: () => Promise<Flow>) =>
      inLine(async () => {
        const { base: before, form: shown } = now.current
        const answered = await request()
        if (!isDirty()) {
          // Publishing stores the draft as it went live: trimmed, and completed from its templates.
          now.current.form = formOf(answered)
          setForm(now.current.form)
          keepSaved(now.current.form)
          if (!isSame(shown, now.current.form)) setFills((count) => count + 1)
        } else if (answered.revision > before + 1) {
          // Someone else saved in between: the next save has to find that out.
          return answered
        }
        await keep(answered)
        return answered
      }),
  }
}

export type Autosave = ReturnType<typeof useAutosave>
