import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { ApiError, api, unwrap } from '../api'
import { useAskOnConflict, useReadAgain } from '../changes'
import { ConfirmDialog, useConfirm, useToast } from '../ui'
import type { Autosave } from './autosave'
import {
  checkQuery,
  type Flow,
  flowQuery,
  flowsKey,
  type Problem,
  people,
} from './model'

/** Turn on, Publish changes, Turn off and Delete: each reads who is inside, asks, and then does it. */

const inside = (count: number) =>
  `${people(count)} ${count === 1 ? 'is' : 'are'} inside`

function TurnOffDialog({
  flow,
  onAnswer,
}: {
  flow: Flow
  onAnswer: (then: 'stop' | 'finish' | null) => void
}) {
  const [then, setThen] = useState<'stop' | 'finish'>('stop')
  const count = flow.people_inside
  const choices = [
    {
      value: 'stop',
      label: 'Stop everyone now',
      note: 'They leave the flow and get nothing more from it.',
    },
    {
      value: 'finish',
      label: `Let the ${people(count)} inside finish`,
      note: 'They get the rest of their messages. The flow is off once they are through.',
    },
  ] as const
  return (
    <ConfirmDialog
      question={{
        title: `Turn off "${flow.name}"?`,
        body: `From now on nobody new enters. ${
          count === 0 ? 'Nobody is inside now.' : `${inside(count)}.`
        }`,
        confirm: 'Turn off',
      }}
      onAnswer={(yes) => onAnswer(yes ? then : null)}
    >
      {count === 0 ? null : (
        <fieldset className="space-y-2 pt-2">
          <legend className="sr-only">What happens to the people inside</legend>
          {choices.map((choice) => (
            <label key={choice.value} className="flex items-start gap-2">
              <input
                type="radio"
                name="then"
                className="mt-1"
                checked={then === choice.value}
                onChange={() => setThen(choice.value)}
              />
              <span>
                {choice.label}
                <span className="block text-xs text-muted">{choice.note}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
    </ConfirmDialog>
  )
}

export function useLive({
  productId,
  flow,
  auto,
  problems,
  onProblems,
  onDeleted,
}: {
  productId: string
  flow: Flow
  auto: Autosave
  /** What this screen found itself, in the providers' templates. */
  problems: Problem[]
  /** The flow is not finished: shows the first thing to correct. */
  onProblems: (revision: number, problems: Problem[]) => void
  onDeleted: () => void
}) {
  const queryClient = useQueryClient()
  const readAgain = useReadAgain()
  const confirm = useConfirm()
  const askOnConflict = useAskOnConflict()
  const toast = useToast()
  const [asked, setAsked] = useState<{
    flow: Flow
    answer: (then: 'stop' | 'finish' | null) => void
  } | null>(null)
  const param = { id: productId, flowId: flow.id }
  const query = flowQuery(productId, flow.id)
  const onSettled = () =>
    Promise.all(
      [flowsKey(productId), query.queryKey].map((queryKey) =>
        queryClient.invalidateQueries({ queryKey }),
      ),
    )

  const publish = useMutation({
    mutationFn: async () => {
      // What went wrong is said where the flow says that it is saved.
      if (!(await auto.flush())) return null
      const revision = auto.stored()
      const found = [
        ...(await readAgain(checkQuery(productId, flow.id, revision))).problems,
        ...problems,
      ]
      if (found.length > 0) {
        onProblems(revision, found)
        return null
      }
      const fresh = await readAgain(query)
      const count = fresh.people_inside
      const isOn = fresh.status === 'on'
      const now =
        count === 0
          ? 'Nobody is inside now.'
          : `${inside(count)}. They finish on the version they started.`
      const yes = await confirm(
        isOn
          ? {
              title: `Publish the changes to "${fresh.name}"?`,
              body: `${now} New people get the new version.`,
              confirm: 'Publish changes',
            }
          : {
              title: `Turn on "${fresh.name}"?`,
              body: `From now on ${fresh.draft.trigger.event} starts it, and real messages go out. ${now}`,
              confirm: 'Turn on',
            },
      )
      if (!yes) return null
      let warnings: string[] = []
      await auto.act(async () => {
        const answered = await unwrap(
          // The revision that was looked at: anything else is refused.
          api.products[':id'].flows[':flowId'].publish.$post({
            param,
            json: { revision },
          }),
        )
        warnings = answered.warnings.map((warning) => warning.message)
        return answered.flow as Flow
      })
      toast(isOn ? 'Changes published' : 'Flow turned on')
      return [...new Set(warnings)]
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'flow_has_problems') {
        onProblems(
          auto.stored(),
          (error.body as { problems: Problem[] }).problems,
        )
      }
    },
    onSettled,
  })

  const turnOff = useMutation({
    /** With `then` it was asked already. */
    mutationFn: async (then?: 'stop') => {
      const fresh = await readAgain(query)
      const people =
        then ??
        (await new Promise<'stop' | 'finish' | null>((resolve) => {
          setAsked({
            flow: fresh,
            answer: (chosen) => {
              setAsked(null)
              resolve(chosen)
            },
          })
        }))
      if (!people) return
      const answered = await auto.act(
        async () =>
          (
            await unwrap(
              api.products[':id'].flows[':flowId']['turn-off'].$post({
                param,
                json: { people },
              }),
            )
          ).flow as Flow,
      )
      toast(
        answered.status === 'finishing'
          ? 'Nobody new enters now'
          : 'Flow turned off',
      )
    },
    onSettled,
  })

  const stopAll = async () => {
    const count = flow.people_inside
    const yes = await confirm({
      title: 'Stop everyone now?',
      body: `${inside(count)}. They leave the flow and get nothing more from it.`,
      confirm: 'Stop everyone now',
    })
    if (yes) turnOff.mutate('stop')
  }

  const remove = useMutation({
    mutationFn: async () => {
      const fresh = await readAgain(query)
      const count = fresh.people_inside
      const yes = await confirm({
        title: `Delete "${fresh.name}"?`,
        body: `${
          count === 0
            ? 'Nobody is inside now.'
            : `${inside(count)}. They stop now and get nothing more from it.`
        } A deleted flow does not come back.`,
        confirm: 'Delete',
      })
      if (!yes) return false
      // An own save still on its way would look like someone else's change.
      await auto.flush()
      const done = await askOnConflict(
        { name: fresh.name, revision: auto.stored() },
        'Delete',
        (revision) =>
          unwrap(
            api.products[':id'].flows[':flowId'].$delete({
              param,
              query: { revision: String(revision) },
            }),
          ),
      )
      return done !== null
    },
    onSuccess: (gone) => {
      if (!gone) return onSettled()
      toast('Flow deleted')
      onDeleted()
      queryClient.removeQueries({ queryKey: query.queryKey })
      return queryClient.invalidateQueries({ queryKey: flowsKey(productId) })
    },
  })

  const dialog: ReactNode = asked ? (
    <TurnOffDialog flow={asked.flow} onAnswer={asked.answer} />
  ) : null
  const latest = [publish, turnOff, remove].reduce((one, other) =>
    other.submittedAt > one.submittedAt ? other : one,
  )
  return {
    dialog,
    busy: publish.isPending || turnOff.isPending || remove.isPending,
    /** Of the last thing that was tried. */
    error: latest.error,
    warnings: latest === publish ? (publish.data ?? []) : [],
    publish: () => publish.mutate(),
    turnOff: () => turnOff.mutate(undefined),
    stopAll,
    remove: () => remove.mutate(),
  }
}
