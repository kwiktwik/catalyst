declare const __GIT_SHA__: string

/** Replaced at build time with the git commit that was deployed. */
export const gitSha: string = __GIT_SHA__
