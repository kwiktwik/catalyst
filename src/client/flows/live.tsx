import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'
import { transactionalSentence } from '../../worker/explain'
import { ApiError, api, unwrap } from '../api'
import { useAskOnConflict, useReadAgain } from '../changes'
import { useTransactionalOn } from '../pages/Product'
import { askResume } from '../rules/model'
import { ConfirmDialog, type Question, useConfirm, useToast } from '../ui'
import type { Autosave } from './autosave'
import {
  checkQuery,
  type Flow,
  flowQuery,
  flowsKey,
  type Problem,
  people,
  ruleMessages,
} from './model'
import { allSteps } from './tree'

/** Turn on, Publish changes, Turn off and Delete: each reads who is inside, asks, and then does it. */

/** Who is inside, and what the rule before the flow still has to send. */
function insideNow(flow: Flow): string {
  const count = flow.people_inside
  const waiting = ruleMessages(flow)
  const inside =
    count === 0
      ? 'Nobody is inside now.'
      : `${people(count)} ${count === 1 ? 'is' : 'are'} inside.`
  return waiting === 0
    ? inside
    : `${inside} ${ruleWaits(waiting, flow.replaces?.name ?? '')}`
}

export function ruleWaits(waiting: number, rule: string): string {
  return waiting === 1
    ? `1 message of the rule "${rule}" is still waiting.`
    : `${waiting} messages of the rule "${rule}" are still waiting.`
}

/** Someone the flow still has something for. */
const isBusy = (flow: Flow) => flow.people_inside + ruleMessages(flow) > 0

type People = 'stop' | 'finish'

type Ask = {
  question: Question
  /** What may happen to the people inside, the usual one first. None: nobody is there to ask about. */
  choices: { value: People; label: string; note: string }[]
  /** Without choices, the answer of a yes. */
  usual: People
}

function PeopleDialog({
  ask: { question, choices, usual },
  onAnswer,
}: {
  ask: Ask
  onAnswer: (then: People | null) => void
}) {
  const [then, setThen] = useState<People>(usual)
  return (
    <ConfirmDialog
      question={question}
      onAnswer={(yes) => onAnswer(yes ? then : null)}
    >
      {choices.length === 0 ? null : (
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

function askTurnOff(flow: Flow): Ask {
  const count = flow.people_inside
  return {
    question: {
      title: `Turn off "${flow.name}"?`,
      body: `From now on nobody new enters. ${insideNow(flow)}`,
      confirm: 'Turn off',
    },
    usual: 'stop',
    choices: isBusy(flow)
      ? [
          {
            value: 'stop',
            label: 'Stop everyone now',
            note: 'They leave the flow and get nothing more from it.',
          },
          {
            value: 'finish',
            label:
              count > 0
                ? `Let the ${people(count)} inside finish`
                : 'Let the waiting messages go out',
            note: 'They get the rest of their messages. The flow is off once they are through.',
          },
        ]
      : [],
  }
}

function askPublish(flow: Flow, transactionalOn: boolean): Ask {
  const marked = transactionalOn
    ? allSteps(flow.draft.steps).filter(
        (step) => step.type === 'message' && step.transactional,
      ).length
    : 0
  const kinds = marked > 0 ? ` ${transactionalSentence(marked)}` : ''
  const isOn = flow.status === 'on'
  const { replaces } = flow
  const takesOver =
    replaces && !replaces.retired
      ? ` It takes over from the rule "${replaces.name}", which starts nothing any more.${
          replaces.messages_waiting > 0
            ? ` What the rule still has waiting (${replaces.messages_waiting}) goes out.`
            : ''
        }`
      : ''
  const event = flow.draft.trigger.event
  // Everyone inside is on the version before this one, and so is what the rule left.
  const old = flow.people_inside + ruleMessages(flow)
  return {
    question: isOn
      ? {
          title: `Publish the changes to "${flow.name}"?`,
          body: `${insideNow(flow)} New people get the new version.${kinds}`,
          confirm: 'Publish changes',
        }
      : {
          title: `Turn on "${flow.name}"?`,
          body: `From now on ${event} starts it, and real messages go out.${takesOver}${kinds} ${insideNow(flow)}`,
          confirm: 'Turn on',
        },
    usual: 'finish',
    choices: isBusy(flow)
      ? [
          {
            value: 'finish',
            label: 'Let them finish',
            note: 'They finish on the version they started.',
          },
          {
            value: 'stop',
            label: `Stop everyone on the old version (${old})`,
            note: 'They leave the flow and get nothing more from it.',
          },
        ]
      : [],
  }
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
  const transactionalOn = useTransactionalOn()
  const toast = useToast()
  const [asked, setAsked] = useState<{
    ask: Ask
    answer: (then: People | null) => void
  } | null>(null)
  const choose = (ask: Ask) =>
    new Promise<People | null>((resolve) => {
      setAsked({
        ask,
        answer: (chosen) => {
          setAsked(null)
          resolve(chosen)
        },
      })
    })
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
      const isOn = fresh.status === 'on'
      const then = await choose(askPublish(fresh, transactionalOn))
      if (!then) return null
      let warnings: string[] = []
      await auto.act(async () => {
        const answered = await unwrap(
          // The revision that was looked at: anything else is refused.
          api.products[':id'].flows[':flowId'].publish.$post({
            param,
            json: { revision, people: then },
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
      const people = then ?? (await choose(askTurnOff(fresh)))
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

  /** Holds its messages, or lets them go on once the person said yes. */
  const pause = useMutation({
    mutationFn: async () => {
      const resumes = flow.paused_at !== null
      if (resumes && !(await confirm(askResume(flow.name)))) return
      const one = api.products[':id'].flows[':flowId']
      await auto.act(
        async () =>
          (
            await unwrap(
              resumes
                ? one.resume.$post({ param })
                : one.pause.$post({ param }),
            )
          ).flow as Flow,
      )
      toast(resumes ? 'The flow goes on' : 'Flow paused')
    },
    onSettled,
  })

  const stopAll = async () => {
    const yes = await confirm({
      title: 'Stop everyone now?',
      body: `${insideNow(flow)} They leave the flow and get nothing more from it.`,
      confirm: 'Stop everyone now',
    })
    if (yes) turnOff.mutate('stop')
  }

  const remove = useMutation({
    mutationFn: async () => {
      const fresh = await readAgain(query)
      const { replaces } = fresh
      const stops = isBusy(fresh)
        ? ' They stop now and get nothing more from it.'
        : ''
      const goesOn =
        replaces && !replaces.retired
          ? ` The rule "${replaces.name}" stays as it is.`
          : ''
      const yes = await confirm({
        title: `Delete "${fresh.name}"?`,
        body: `${insideNow(fresh)}${stops} A deleted flow does not come back.${goesOn}`,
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
    <PeopleDialog ask={asked.ask} onAnswer={asked.answer} />
  ) : null
  const latest = [publish, turnOff, remove, pause].reduce((one, other) =>
    other.submittedAt > one.submittedAt ? other : one,
  )
  return {
    dialog,
    busy:
      publish.isPending ||
      turnOff.isPending ||
      remove.isPending ||
      pause.isPending,
    /** Of the last thing that was tried. */
    error: latest.error,
    warnings: latest === publish ? (publish.data ?? []) : [],
    publish: () => publish.mutate(),
    turnOff: () => turnOff.mutate(undefined),
    stopAll,
    pause: () => pause.mutate(),
    remove: () => remove.mutate(),
  }
}
