import { type ReactNode, useId, useState } from 'react'
import {
  type AgentTask,
  checkFlowTask,
  connectChannelTask,
  createRuleTask,
  testRuleTask,
  turnOnRuleTask,
} from '../agent-block'
import { AskAgent } from '../agent-key'
import { fromHome } from '../paths'
import { useSwitchRule } from '../rules/model'
import { Button, ButtonLink, Callout, cardLook, ErrorLine } from '../ui'
import type { SetupStep } from './model'

/** The five steps to a first message. Only the current one is open, until the person opens another. */

/** The same step for a coding agent. Step 1 has its own block. */
function agentTask({ id, next }: SetupStep): AgentTask | null {
  const rule = next?.rule
  const flow = next?.flow
  switch (id) {
    case 'connect_channel':
      return connectChannelTask()
    case 'write_message':
      return createRuleTask()
    case 'test':
      return rule ? testRuleTask(rule) : flow ? checkFlowTask(flow) : null
    case 'turn_on':
      return rule ? turnOnRuleTask(rule) : flow ? checkFlowTask(flow) : null
    default:
      return null
  }
}

/** What to do, and its button. The last step is done right here. */
function NextAction({
  productId,
  step,
  turn,
}: {
  productId: string
  step: SetupStep
  turn: ReturnType<typeof useSwitchRule>
}) {
  const { next } = step
  if (!next) return null
  const { rule, action, other } = next
  const task = agentTask(step)
  return (
    <>
      <p className="max-w-3xl">{next.text}</p>
      <div className="flex flex-wrap gap-3 empty:hidden">
        {step.id === 'turn_on' && rule ? (
          <Button
            disabled={turn.isPending}
            onClick={() => turn.mutate({ ...rule, enabled: false })}
          >
            Turn on
          </Button>
        ) : action ? (
          <ButtonLink
            to={`/products/${productId}/${action.path}`}
            state={fromHome}
            variant="primary"
          >
            {action.label}
          </ButtonLink>
        ) : null}
        {other ? (
          <ButtonLink
            to={`/products/${productId}/${other.path}`}
            state={fromHome}
          >
            {other.label}
          </ButtonLink>
        ) : null}
      </div>
      <ErrorLine message={turn.error?.message} />
      {task ? <AskAgent productId={productId} task={task} /> : null}
    </>
  )
}

function StepMark({ step, number }: { step: SetupStep; number: number }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${step.done ? 'bg-good text-on-accent' : 'bg-idle-soft text-idle'}`}
    >
      {step.done ? (
        <svg
          viewBox="0 0 12 12"
          aria-hidden="true"
          className="h-3 w-3 fill-none stroke-current stroke-2"
        >
          <path d="M2 6.5l2.5 2.5L10 3.5" />
        </svg>
      ) : (
        number
      )}
    </span>
  )
}

export function Steps({
  productId,
  steps,
  connectApp,
}: {
  productId: string
  steps: SetupStep[]
  /** What the first step holds. It stays readable once done, for the key in it. */
  connectApp: ReactNode
}) {
  const id = useId()
  // Held here: the step closes once its rule is on, and a warning must stay.
  const turn = useSwitchRule(productId)
  const current = steps.find((step) => !step.done)?.id ?? null
  // The person's choice counts until the next step is the current one.
  const [chosen, setChosen] = useState<{
    during: string | null
    open: string | null
  }>({ during: current, open: current })
  const open = chosen.during === current ? chosen.open : current
  return (
    <>
      <ol className={`${cardLook} divide-y divide-line`}>
        {steps.map((step, index) => {
          const isOpen = open === step.id
          const hasMore = !step.done || step.id === 'connect_app'
          const line = (
            <>
              <StepMark step={step} number={index + 1} />
              <span className="min-w-0 flex-1 sm:flex sm:items-baseline sm:gap-4">
                <span
                  className={`block sm:w-56 sm:shrink-0 ${step.id === current ? 'font-semibold' : 'font-medium'}`}
                >
                  {step.title}
                  <span className="sr-only">
                    {step.done ? ' (done)' : ' (to do)'}
                  </span>
                </span>
                <span className="block min-w-0 text-muted [overflow-wrap:anywhere]">
                  {step.detail}
                </span>
              </span>
            </>
          )
          const look = 'flex w-full items-start gap-3 px-4 py-3 text-left'
          return (
            <li
              key={step.id}
              aria-current={step.id === current ? 'step' : undefined}
            >
              <h2>
                {hasMore ? (
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={isOpen ? `${id}-${step.id}` : undefined}
                    className={`${look} rounded-lg hover:bg-page`}
                    onClick={() =>
                      setChosen({
                        during: current,
                        open: isOpen ? null : step.id,
                      })
                    }
                  >
                    {line}
                  </button>
                ) : (
                  <span className={look}>{line}</span>
                )}
              </h2>
              {isOpen && hasMore ? (
                <div
                  id={`${id}-${step.id}`}
                  className="space-y-4 px-4 pt-1 pb-5 sm:pl-13"
                >
                  <NextAction productId={productId} step={step} turn={turn} />
                  {step.id === 'connect_app' ? connectApp : null}
                </div>
              ) : null}
            </li>
          )
        })}
      </ol>
      {turn.data?.warning ? (
        <Callout tone="warn" role="status">
          {turn.data.warning}
        </Callout>
      ) : null}
    </>
  )
}

/** Every step is done, and the first message has not gone out yet. */
export function WaitingForFirst({ text }: { text: string }) {
  return (
    <Callout tone="idle" role="status">
      {text}. The first real message shows here.
    </Callout>
  )
}
