import { runSkipMatchJob, type SkipMatcher } from '../../src/main/lib/skip-matcher'

/** The worker's job, run in the test's own thread. */
export const inProcessSkipMatcher: SkipMatcher = {
  compareShow: async (episodes, opts) =>
    runSkipMatchJob({ kind: 'show', episodes }, opts?.onProgress) as Awaited<
      ReturnType<SkipMatcher['compareShow']>
    >,
  matchRegions: async (clip, regions) =>
    runSkipMatchJob({ kind: 'regions', clip, regions }) as Awaited<
      ReturnType<SkipMatcher['matchRegions']>
    >
}
