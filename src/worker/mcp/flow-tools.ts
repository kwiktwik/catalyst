import { z } from 'zod'
import type { Bindings } from '../env'
import type { FlowDraft } from '../flows/definition'
import { withFix } from '../flows/fixes'
import { isSame } from '../flows/same'
import type { FlowStop, PathStep } from '../flows/try'
import { findStep } from '../flows/walk'
import { convertRule } from '../services/convert'
import { sourceCounts } from '../services/counts'
import {
  flowGoal,
  flowPeople,
  peopleAtFilters,
  peopleAtStep,
  removeFromFlow,
} from '../services/flow-people'
import {
  changedFlow,
  checkFlowDraft,
  checkWhole,
  createFlow,
  draftOf,
  type FlowJson,
  flowEditBody,
  flowPublishBody,
  flowTurnOffBody,
  lastPublished,
  listFlows,
  newFlowBody,
  pauseFlow,
  readFlow,
  requireFlow,
  requireStorable,
  testFlow,
  turnOffFlow,
  unfinished,
  updateFlow,
} from '../services/flows'
import { invalid, notFound } from '../services/refusal'
import { latestEvent } from '../services/rules'
import { dataKey } from './redact'
import {
  actorOf,
  ask,
  before,
  fixJson,
  flowIds,
  id,
  pageOf,
  personHelp,
  requestIdOf,
  requirePerson,
  revision,
  ruleIds,
  screen,
  userId,
} from './shared'
import { dataNote, type Tool, type ToolContext, tool } from './tool'

/**
 * The tools for flows (docs/MCP.md, "Flows"). An agent writes the draft; the
 * people inside and new ones stay on the published version until a person
 * approves a publish. They are there only while the preview feature `flows` is on.
 */

const flowId = id('the id of a flow')

const definition = z
  .record(z.string(), z.unknown(), {
    error: 'Send the definition as an object.',
  })
  .describe(
    'The whole flow: { "trigger", "entry", "exit_events", "steps" }, and options like "holdout_percent". get_guide with {"step": "flows"} has the format and an example.',
  )

function flowUrl(context: ToolContext, id: string): string {
  return screen(context, `flows/${encodeURIComponent(id)}`)
}

async function checked(env: Bindings, productId: string, draft: FlowDraft) {
  const { problems, warnings } = await checkWhole(env, productId, draft)
  return { problems: problems.map(withFix), warnings }
}

/** The flow with its draft under the name every tool takes it by. */
function flowOut(context: ToolContext, { id, draft, ...flow }: FlowJson) {
  return {
    flow_id: id,
    ...flow,
    url: flowUrl(context, id),
    definition: draft,
  }
}

/** What a draft that was just written needs before it can be published. */
async function draftOut(context: ToolContext, flow: FlowJson) {
  const { problems, warnings } = await checked(
    context.env,
    context.productId,
    flow.draft,
  )
  return {
    flow: flowOut(context, flow),
    /** Empty: the flow is whole. */
    problems,
    warnings,
    next_step:
      problems.length > 0
        ? 'It is saved as a draft, and cannot be tested or published like this. Correct everything under "problems" with one call to update_flow.'
        : 'Call test_flow to see what each step would say and what would stop it. Then publish_flow, which a person approves.',
  }
}

function stopsOut(
  context: ToolContext,
  stops: FlowStop[],
  /** What a fix may link to. */
  ids: { rule_id: string; channel_id: string; user_id: string },
) {
  return stops.map(({ fix, ...stop }) => ({
    ...stop,
    fix: fixJson(context, fix, ids),
  }))
}

function pathOut(
  context: ToolContext,
  step: PathStep,
  flowId: string,
  userId: string,
) {
  if (step.type !== 'message') return step
  const { fields, stops, channel, note, ...rest } = step
  return {
    ...rest,
    channel_id: channel.id,
    channel_name: channel.name,
    would_send: stops.length === 0,
    ...(note === null ? {} : { still_sends: note }),
    stops: stopsOut(context, stops, {
      rule_id: flowId,
      channel_id: channel.id,
      user_id: userId,
    }),
    [dataKey]: { fields },
  }
}

const readTools: Tool[] = [
  tool({
    name: 'list_flows',
    title: 'List flows',
    description:
      'Every flow, oldest first: the event that starts it, whether it is on, how many people are inside now and how many messages it sent in 7 days. A flow is a series of messages with waits and conditions between them.',
    input: z.strictObject({ before }),
    list: true,
    async run(context, input) {
      const { env, productId } = context
      const [flows, counts] = await Promise.all([
        listFlows(env, productId),
        sourceCounts(env, productId, Date.now()),
      ])
      const page = pageOf(flows, (flow) => flow.id, input.before)
      return {
        result: {
          flows: page.rows.map(({ id, ...flow }) => ({
            flow_id: id,
            ...flow,
            people_inside: counts[id]?.people_inside ?? 0,
            sent_7_days: counts[id]?.sent_7_days ?? 0,
            url: flowUrl(context, id),
          })),
          next_before: page.next_before,
        },
      }
    },
  }),
  tool({
    name: 'get_flow',
    title: 'Get a flow',
    description:
      'One flow, whole. "definition" is the draft you change with update_flow, "problems" is what keeps it from being published, and "live_definition" is what people go through now when that is not the same.',
    input: z.strictObject({ flow_id: flowId }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      const flow = await readFlow(env, productId, input.flow_id)
      const [live, { problems, warnings }] = await Promise.all([
        flow.unpublished_changes
          ? lastPublished(env, await requireFlow(env, productId, flow.id))
          : null,
        checked(env, productId, flow.draft),
      ])
      return {
        result: {
          flow: {
            ...flowOut(context, flow),
            /** `null` when nothing is published, or it is the same as `definition`. */
            live_definition: live?.definition ?? null,
          },
          problems,
          warnings,
        },
      }
    },
  }),
  tool({
    name: 'list_flow_people',
    title: 'List the people in a flow',
    description:
      'Without "step_id": how many people wait at each step of the live version now, and how many passed it in 30 days; how many came in and how many were held out ("holdout_percent"); and for a flow with a "goal", how many of each did it in time. With it: who waits at that step, 50 a page, the one who goes on first on top.',
    input: z.strictObject({
      flow_id: flowId,
      step_id: id('the id of a step')
        .optional()
        .describe('The id of a step, for the people who wait there.'),
      after: peopleAtFilters.shape.after.describe(
        'With "step_id": the "next_after" of the page before this one.',
      ),
    }),
    list: true,
    ifNotFound: `${flowIds} Call list_flow_people without "step_id" for the ids of its steps.`,
    async run(context, input) {
      const { env, productId } = context
      const { flow_id, step_id, after } = input
      if (step_id !== undefined) {
        const page = await peopleAtStep(env, productId, flow_id, step_id, {
          after,
        })
        if (page.people.length === 0 && after === undefined) {
          const { steps, earlier } = await flowPeople(
            env,
            productId,
            flow_id,
            Date.now(),
          )
          if (![...steps, ...earlier].some((one) => one.step_id === step_id)) {
            throw notFound('There is no step with this id in the live version.')
          }
        }
        return {
          people: page.people.map((person) => person.user_id),
          result: { flow_id, step_id, ...page },
        }
      }
      const now = Date.now()
      const [people, { goal }] = await Promise.all([
        flowPeople(env, productId, flow_id, now),
        flowGoal(env, productId, flow_id, now),
      ])
      const live = people.version
      return {
        result: {
          flow_id,
          /** `null`: it was never published, so nobody has been in it. */
          live_version: live?.number ?? null,
          days: people.days,
          entered: people.entered,
          held_out: people.held_out,
          /** `null` for a flow without a "goal". */
          goal,
          steps: people.steps.map((step) => ({
            ...step,
            type: live && findStep(live.definition.steps, step.step_id)?.type,
          })),
          /** Steps only an earlier version has, where someone still is. */
          earlier: people.earlier,
        },
      }
    },
  }),
]

const writeTools: Tool[] = [
  tool({
    name: 'create_flow',
    title: 'Create a flow',
    access: 'build',
    description:
      'Creates a flow as a draft, which sends nothing. It answers with everything that is still missing or wrong, all at once. After it: test_flow, then publish_flow.',
    input: z.strictObject({
      request_id: requestIdOf('flow', 'cart-reminder-1'),
      name: newFlowBody.shape.name.describe('A short label for the screens.'),
      definition,
    }),
    async run(context, input) {
      const { env, productId } = context
      await requireStorable(env, productId, input.definition)
      const flow = await createFlow(
        env,
        productId,
        actorOf(context),
        { name: input.name, draft: input.definition },
        { requestId: input.request_id },
      )
      return { result: { status: 'done', ...(await draftOut(context, flow)) } }
    },
  }),
  tool({
    name: 'update_flow',
    title: 'Change a flow',
    access: 'build',
    description:
      'Changes the name, the draft or both. People keep going through the published version until publish_flow is approved. It answers with everything that is still missing or wrong.',
    input: z.strictObject({
      flow_id: flowId,
      revision,
      name: flowEditBody.shape.name.describe('A short label for the screens.'),
      definition: definition
        .optional()
        .describe(
          'The whole draft: it replaces the stored one. Start from "definition" in get_flow, and keep the ids of the steps that stay.',
        ),
    }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      await requireFlow(env, productId, input.flow_id)
      if (input.definition !== undefined) {
        await requireStorable(env, productId, input.definition)
      }
      const flow = await updateFlow(
        env,
        productId,
        actorOf(context),
        input.flow_id,
        {
          name: input.name,
          draft: input.definition,
          revision: input.revision,
        },
      )
      return { result: { status: 'done', ...(await draftOut(context, flow)) } }
    },
  }),
  tool({
    name: 'test_flow',
    title: 'Test a flow',
    access: 'build',
    description:
      'The way one event that arrived would take its person through the draft, waits skipped: every message filled in, everything that would stop it, until when its allowed hours would hold it now ("held_until"), and how many messages count for this person against the cap ("cap"). It sends nothing and stores only that the flow was tested.',
    input: z.strictObject({
      flow_id: flowId,
      event_id: id('the id of an event')
        .optional()
        .describe(
          'An event of the name that starts the flow. Default: the latest one.',
        ),
    }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireFlow(env, productId, input.flow_id)
      const { event: name } = draftOf(row).trigger
      const eventId =
        input.event_id ?? (await latestEvent(env, productId, name))?.eventId
      if (eventId === undefined) {
        const { problems } = await checkFlowDraft(env, productId, row.id, {
          templates: false,
        })
        if (problems.length > 0) throw unfinished(problems, 'test it')
        throw invalid(
          'event_id',
          `No ${name} event has arrived yet, so there is nothing to test with. The app has to send one first.`,
        )
      }
      const tried = await testFlow(env, productId, row.id, eventId)
      const { properties, ...event } = tried.event
      return {
        people: [event.user_id],
        result: {
          status: 'done',
          flow_id: row.id,
          /** This event starts the flow, and nothing has ended it since. */
          would_start: tried.stops.length === 0,
          stops: stopsOut(context, tried.stops, {
            rule_id: row.id,
            channel_id: '',
            user_id: event.user_id,
          }),
          path: tried.path.map((step) =>
            pathOut(context, step, row.id, event.user_id),
          ),
          event,
          tested_at: tried.tested_at,
          revision: tried.revision,
          [dataKey]: { properties, traits: tried.user.traits },
          note: dataNote,
        },
      }
    },
  }),
  tool({
    name: 'convert_rule',
    title: 'Make a flow from a rule',
    access: 'build',
    description:
      'Makes a draft flow that does what a rule does. The rule goes on as it is until publish_flow is approved: from then on the flow takes its place. Asked again, it returns the same flow.',
    input: z.strictObject({ rule_id: id('the id of a rule') }),
    ifNotFound: ruleIds,
    async run(context, input) {
      const { env, productId } = context
      const { flow, made } = await convertRule(
        env,
        productId,
        actorOf(context),
        input.rule_id,
      )
      return {
        result: { status: 'done', made, ...(await draftOut(context, flow)) },
      }
    },
  }),
  tool({
    name: 'publish_flow',
    title: 'Publish a flow',
    access: 'build',
    asks: true,
    description:
      'Turns the flow on with its draft as the live version, so it sends real messages to real people. Call test_flow first.',
    input: z.strictObject({
      flow_id: flowId,
      revision,
      people: flowPublishBody.shape.people.describe(
        'What happens to the people inside an older version: they "finish" on it, or "stop" now.',
      ),
    }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireFlow(env, productId, input.flow_id)
      if (row.draftRevision !== input.revision) {
        throw await changedFlow(env, row)
      }
      const { problems, flow } = await checkWhole(env, productId, draftOf(row))
      if (!flow) throw unfinished(problems, 'publish it')
      const wasOn = row.status === 'on'
      const live = wasOn ? await lastPublished(env, row) : null
      if (live && isSame(live.definition, flow)) {
        const json = await readFlow(env, productId, row.id)
        return { result: { status: 'done', flow: flowOut(context, json) } }
      }
      return ask(context, {
        action: 'publish_flow',
        target: { id: row.id, name: row.name, revision: row.draftRevision },
        input: { people: input.people, was_on: wasOn },
      })
    },
  }),
  tool({
    name: 'pause_flow',
    title: 'Pause a flow',
    access: 'build',
    description:
      'Holds the messages of a flow that is on or finishing, at once and whatever its revision. People still enter and go on through it; nothing is sent and nothing is skipped until it is resumed. Then what is more than 24 hours late is skipped as held_too_long. To stop it for good, call turn_off_flow.',
    input: z.strictObject({ flow_id: flowId }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      const actor = actorOf(context)
      const flow = await pauseFlow(env, productId, actor, input.flow_id, true)
      return { result: { status: 'done', flow: flowOut(context, flow) } }
    },
  }),
  tool({
    name: 'resume_flow',
    title: 'Resume a flow',
    access: 'build',
    asks: true,
    description:
      'Lets a paused flow go on ("paused_at" in get_flow): what it held goes out, except what is more than 24 hours late by then.',
    input: z.strictObject({ flow_id: flowId, revision }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireFlow(env, productId, input.flow_id)
      if (row.draftRevision !== input.revision) {
        throw await changedFlow(env, row)
      }
      if (row.pausedAt === null) {
        const flow = await readFlow(env, productId, row.id)
        return { result: { status: 'done', flow: flowOut(context, flow) } }
      }
      return ask(context, {
        action: 'resume_flow',
        target: { id: row.id, name: row.name, revision: row.draftRevision },
      })
    },
  }),
  tool({
    name: 'turn_off_flow',
    title: 'Turn off a flow',
    access: 'build',
    description:
      'Nobody new comes in, at once and whatever its revision. You say what happens to the people inside.',
    input: z.strictObject({
      flow_id: flowId,
      people: flowTurnOffBody.shape.people
        .unwrap()
        .describe(
          '"stop": they get nothing more. "finish": they go on to the end, and the flow is "finishing" until the last one is through. Ask the person when they did not say.',
        ),
    }),
    ifNotFound: flowIds,
    async run(context, input) {
      const flow = await turnOffFlow(
        context.env,
        context.productId,
        actorOf(context),
        input.flow_id,
        { people: input.people },
      )
      return { result: { status: 'done', flow: flowOut(context, flow) } }
    },
  }),
  tool({
    name: 'remove_person_from_flow',
    title: 'Remove a person from a flow',
    access: 'build',
    description:
      'The person leaves the flow now and gets nothing more from it. The next event that starts the flow takes them in again, unless its no_reentry_seconds is not over; to stop messages for good, call unsubscribe_person.',
    input: z.strictObject({ flow_id: flowId, user_id: userId }),
    ifNotFound: `${flowIds} ${personHelp}`,
    async run(context, input) {
      const { env, productId } = context
      const { flow_id, user_id } = input
      await requireFlow(env, productId, flow_id)
      await requirePerson(context, user_id)
      const { removed } = await removeFromFlow(
        env,
        productId,
        actorOf(context),
        user_id,
        flow_id,
      )
      return {
        people: [user_id],
        result: {
          status: 'done',
          flow_id,
          user_id,
          /** `false`: they were not in it. */
          removed,
        },
      }
    },
  }),
  tool({
    name: 'delete_flow',
    title: 'Delete a flow',
    access: 'build',
    asks: true,
    description:
      'Deletes a flow, and everyone inside gets nothing more from it. To only stop it, call turn_off_flow.',
    input: z.strictObject({ flow_id: flowId, revision }),
    ifNotFound: flowIds,
    async run(context, input) {
      const { env, productId } = context
      const row = await requireFlow(env, productId, input.flow_id)
      if (row.draftRevision !== input.revision) {
        throw await changedFlow(env, row)
      }
      return ask(context, {
        action: 'delete_flow',
        target: { id: row.id, name: row.name, revision: row.draftRevision },
      })
    },
  }),
]

const onlyWithFlows = (one: Tool): Tool => ({ ...one, preview: 'flows' })

export const flowReadTools = readTools.map(onlyWithFlows)
export const flowTools = writeTools.map(onlyWithFlows)
