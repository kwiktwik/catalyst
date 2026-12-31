/**
 * The channel registry. Code outside this folder imports channels from here and
 * never names a kind: it reads `getChannel(kind)` and `listChannels()`.
 *
 * Adding a kind is one new file in this folder that ends with
 * `registerChannel(<adapter>)`, and one import line below (docs/CHANNELS.md).
 */

// One line per kind.
import './webhook'
import './whatsapp-cloud'
import './email-resend'
import './email-cloudflare'

export {
  getChannel,
  listChannels,
  listMediums,
  messagesName,
  registerChannel,
} from './registry'
export type {
  ChannelAdapter,
  ChannelTemplate,
  ChannelUpdate,
  EventRow,
  Field,
  SendResult,
  SetupItem,
  TemplateInput,
  TemplateList,
  TemplateListProblem,
} from './types'
