import { createMiddleware } from 'hono/factory'
import type { Bindings } from './env'
import { type AppEnv, apiError } from './http'

/**
 * Parts that are built but not finished. Each is off unless the var
 * `PREVIEW_FEATURES` names it, so `main` can always be deployed.
 */
const previewFeatures = ['flows'] as const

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
