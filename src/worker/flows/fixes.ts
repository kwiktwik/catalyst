import { flowEntries } from '../db/schema'
import { limits } from '../limits'
import type { FlowProblem } from './check'
import { messageOps, stepTypes } from './definition'

/** How to correct a problem of a flow's definition, for an agent that wrote it (docs/MCP.md, "Flows"). */

const valueCondition =
  '{ "path": "properties.… or traits.…", "op": "eq, neq, gt, gte, lt, lte, contains, exists or not_exists", "value": text, a number, true or false }'
const steps = `Send a list of steps. A flow takes at most ${limits.stepsPerFlow}, the ones in "yes" and "no" counted, and conditions go at most ${limits.conditionLevelsPerFlow} levels deep.`

/** Where a step without a usable id is, before the name of its field. */
const place = /^steps\.\d+(?:\.(?:yes|no)\.\d+)*(?:\.|$)/

function fixOf({ step_id, field }: FlowProblem): string {
  const known = step_id === null ? field.replace(place, '') : field
  const [name, part] = known.split('.')
  switch (name) {
    case '':
      return field === ''
        ? 'Send { "trigger", "entry", "exit_events", "steps" }.'
        : `Send the step as an object with "id" and "type", one of ${stepTypes.join(', ')}, and the fields of that type.`
    case 'trigger':
      return part === 'conditions'
        ? `Send trigger.conditions as a list of at most ${limits.conditionsPerRule}, each ${valueCondition}. Leave the list empty to take every event.`
        : 'Set trigger.event to the name of the event that starts the flow, as list_event_names has it.'
    case 'entry':
      return `Set entry to ${flowEntries.map((one) => `"${one}"`).join(' or ')}.`
    case 'exit_events':
      return `Send exit_events as a list of at most ${limits.exitEventsPerFlow} event names, each once, as list_event_names has them. Leave it empty when nothing ends the flow early.`
    case 'key':
      return 'Set key to one property that the trigger, the exit events and the events the conditions ask for all carry, like "properties.order_id". Leave it out for one run per person.'
    case 'no_reentry_seconds':
      return `Set no_reentry_seconds to a whole number from ${limits.noReentrySeconds.min} to ${limits.noReentrySeconds.max}, or leave it out to let people in again at once.`
    case 'not_counted':
      return 'Set not_counted to true or false, or leave it out.'
    case 'holdout_percent':
      return `Set holdout_percent to a whole number from ${limits.holdoutPercent.min} to ${limits.holdoutPercent.max}, or leave it out to hold out nobody. It has to be left out when a message of the flow is transactional.`
    case 'goal':
      return `Set goal to { "event": "<name>", "days": ${limits.goalDays.min} to ${limits.goalDays.max} } with a name from list_event_names, or leave it out.`
    case 'steps':
    case 'yes':
    case 'no':
      return steps
    case 'id':
      return `Set id to ${limits.stepId.max} characters at most, letters, digits, "_" or "-", that no other step of the flow has.`
    case 'type':
      return `Set type to one of ${stepTypes.join(', ')}.`
    case 'seconds':
      return `Set seconds to a whole number from 1 to ${limits.pathWaitSeconds}. All waits on one way through the flow add up to at most that, which is ${limits.pathWaitSeconds / 86_400} days.`
    case 'channel_id':
      return 'Set channel_id to one of list_channels. If there is none, call request_channel_connection.'
    case 'message':
      return `Correct ${part ? known : 'message'}. list_channel_kinds has the messageFields of the channel’s kind, and list_templates what a channel with templates may send.`
    case 'send_hours':
      return `Set send_hours to { "from": "09:00", "to": "21:00", "time_zone": "Asia/Kolkata" }: two times of the day at least ${limits.sendHoursMinutes} minutes apart and an IANA time zone. "time_zone_trait" like "traits.time_zone" is optional. Leave it out to send at any hour.`
    case 'transactional':
      return 'Set transactional to true or false, or leave it out for a marketing message.'
    case 'all':
      return `Send all as a list of 1 to ${limits.conditionsPerRule}, each ${valueCondition}, or { "event": "<name>", "op": "happened" or "not_happened" }, or { "message": "<id of an earlier message step>", "op": ${messageOps.map((op) => `"${op}"`).join(', ')} }, or { "medium": "<medium of a channel kind>", "op": "reachable", "transactional": true or left out }.`
    case 'size':
      return `Shorten the messages: the whole definition is at most ${limits.flowDraftBytes / 1024} KB.`
    default:
      return 'Call get_guide with {"step": "flows"} for the format.'
  }
}

export function withFix(problem: FlowProblem): FlowProblem & { fix: string } {
  return { ...problem, fix: fixOf(problem) }
}
