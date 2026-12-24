import { Worker } from 'worker_threads'
import {
  compareShow,
  matchFingerprintRegions,
  type ComparableEpisode,
  type FingerprintRegion,
  type PerEpisodeSamples,
  type RegionMatch
} from './skip-match'

/** Runs the fingerprint comparison of `skip-match.ts` somewhere. */
export interface SkipMatcher {
  compareShow(
    episodes: ComparableEpisode[],
    opts?: { signal?: AbortSignal; onProgress?: (current: number, total: number) => void }
  ): Promise<Record<string, PerEpisodeSamples>>
  /** `clip` against each of `regions`, in order. */
  matchRegions(
    clip: FingerprintRegion,
    regions: FingerprintRegion[],
    opts?: { signal?: AbortSignal }
  ): Promise<(RegionMatch | null)[]>
}

export type SkipMatchJob =
  | { kind: 'show'; episodes: ComparableEpisode[] }
  | { kind: 'regions'; clip: FingerprintRegion; regions: FingerprintRegion[] }

export type SkipMatchMessage =
  | { type: 'progress'; current: number; total: number }
  | { type: 'result'; value: unknown }

/** What the worker does with a job; here so tests can run it without a thread. */
export function runSkipMatchJob(
  job: SkipMatchJob,
  onProgress?: (current: number, total: number) => void
): Record<string, PerEpisodeSamples> | (RegionMatch | null)[] {
  if (job.kind === 'show') return compareShow(job.episodes, onProgress)
  return job.regions.map((region) => matchFingerprintRegions(job.clip, region))
}

/**
 * One worker thread per job, ended with it. A cancel terminates the thread, so
 * it takes effect mid-pair. A worker that can't start rejects the job: there is
 * deliberately no fallback to the main thread, which the job would freeze.
 */
export function createWorkerSkipMatcher(workerPath: string): SkipMatcher {
  function run<T>(
    job: SkipMatchJob,
    signal?: AbortSignal,
    onProgress?: (current: number, total: number) => void
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error('analysis cancelled'))
    return new Promise<T>((resolve, reject) => {
      const worker = new Worker(workerPath, { workerData: job })
      const settle = (fn: () => void): void => {
        signal?.removeEventListener('abort', onAbort)
        void worker.terminate()
        fn()
      }
      const onAbort = (): void => settle(() => reject(new Error('analysis cancelled')))
      signal?.addEventListener('abort', onAbort, { once: true })
      worker.on('message', (msg: SkipMatchMessage) => {
        if (msg.type === 'progress') {
          if (!signal?.aborted) onProgress?.(msg.current, msg.total)
        } else settle(() => resolve(msg.value as T))
      })
      worker.once('error', (err) => settle(() => reject(err)))
      worker.once('exit', (code) =>
        settle(() => reject(new Error(`skip-match worker exited early (${code})`)))
      )
    })
  }

  return {
    compareShow: (episodes, opts) =>
      run({ kind: 'show', episodes }, opts?.signal, opts?.onProgress),
    matchRegions: (clip, regions, opts) =>
      regions.length === 0
        ? Promise.resolve([])
        : run({ kind: 'regions', clip, regions }, opts?.signal)
  }
}
