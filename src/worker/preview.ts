import { createMiddleware } from 'hono/factory'
import type { Bindings } from './env'
import { type AppEnv, apiError } from './http'

/**
 * Parts that can be switched off. Each is off unless the var `PREVIEW_FEATURES`
 * names it: that hides one that is not finished, and stops a live one without a
 * rollback (docs/DEPLOY.md). `flows` is finished and on; `transactional` waits
 * for a person to add it, and so does `message_conditions`: conditions about a
 * message of the flow, and about where a person can be reached (docs/FLOWS.md), `flow_key`: one run per order, and
 * `channel_pace`: at most so many messages through a channel (docs/CHANNELS.md).
 */
const previewFeatures = [
  'flows',
  'transactional',
  'message_conditions',
  'flow_key',
  'channel_pace',
] as const

export type PreviewFeature = (typeof previewFeatures)[number]

export function previewOn(
  env: Pick<Bindings, 'PREVIEW_FEATURES'>,
  feature: PreviewFeature,
): boolean {
  return (env.PREVIEW_FEATURES ?? '')
    .split(',')
    .some((name) => name.trim() === feature)
}

/** The ones that are on, for the screens: they link to nothing else. */
export function previewsOn(
  env: Pick<Bindings, 'PREVIEW_FEATURES'>,
): PreviewFeature[] {
  return previewFeatures.filter((feature) => previewOn(env, feature))
}

/** With the feature off, its routes answer as if they were not there. */
export function onlyPreview(feature: PreviewFeature) {
  return createMiddleware<AppEnv>(async (c, next) =>
    previewOn(c.env, feature)
      ? next()
      : apiError(c, 404, 'not_found', 'No route matches this path.'),
  )
}
