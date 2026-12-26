import type { MessagePortMain } from 'electron'
import type { MpvAdapter } from '../../../native/mpv/index'
import { hasNoMpvFiles, missingMpvFile, type MpvFiles } from '../lib/mpv-library'
import { askAdapter } from './adapter'
import type { MpvHostReply, MpvHostRequest } from './protocol'

/** The part of Electron's `UtilityProcess` used here. */
export interface MpvProcess {
  postMessage(message: MpvHostRequest, transfer?: MessagePortMain[]): void
  on(event: 'message', listener: (message: MpvHostReply) => void): unknown
  on(event: 'exit', listener: (code: number) => void): unknown
  kill(): boolean
}

export interface MpvServiceDeps {
  /** Null where the app has no libmpv. */
  files: MpvFiles | null
  fork: () => MpvProcess
  /** The adapter Chromium draws with, if it is known. */
  getAdapter: () => Promise<MpvAdapter | undefined>
  timeoutMs?: number
}

export interface MpvService {
  /**
   * `load` starts the mpv process once and tries the library. Without it nothing
   * is loaded: a user who never chooses mpv never pays for it.
   */
  getStatus(load: boolean): Promise<MpvStatus>
  /** The notices that ship with the library, or null where there is none. */
  noticesFile(): string | null
}

const PROBE_TIMEOUT_MS = 45_000

export function createMpvService(deps: MpvServiceDeps): MpvService {
  let probing: Promise<MpvStatus> | null = null
  let known: MpvStatus | null = null

  async function probe(files: MpvFiles): Promise<MpvStatus> {
    const adapter = await askAdapter(deps.getAdapter)
    return new Promise((resolve) => {
      const child = deps.fork()
      let settled = false
      const settle = (status: MpvStatus): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(status)
        child.kill()
      }
      const timer = setTimeout(
        () => settle({ state: 'failed', reason: 'mpv did not answer in time' }),
        deps.timeoutMs ?? PROBE_TIMEOUT_MS
      )
      child.on('message', (reply) => {
        if (reply.type === 'failed') return settle({ state: 'failed', reason: reply.reason })
        if (reply.type !== 'probed') return
        const { mpv, ffmpeg, adapter: name, software } = reply
        settle({ state: 'available', mpv, ffmpeg, adapter: name, software })
      })
      child.on('exit', (code) =>
        settle({ state: 'failed', reason: `the mpv process stopped (exit code ${code})` })
      )
      child.postMessage({ type: 'probe', files, adapter })
    })
  }

  return {
    noticesFile: () => deps.files?.notices ?? null,
    async getStatus(load) {
      if (!deps.files) return { state: 'unsupported-platform' }
      if (hasNoMpvFiles(deps.files)) return { state: 'not-included' }
      const missing = missingMpvFile(deps.files)
      if (missing) return { state: 'failed', reason: missing }
      if (!load) return known ?? { state: 'not-loaded' }
      // A failure is tried again: the user may have replaced the file.
      if (known?.state === 'available') return known
      probing ??= probe(deps.files).finally(() => (probing = null))
      return (known = await probing)
    }
  }
}
