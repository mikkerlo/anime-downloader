// The first-launch ffmpeg/fpcalc installs, single-flight (#567). Both the boot
// task and the online kick-off start them, and an archive still streaming
// through an offline spell would otherwise race a second install extracting
// into the same directory.

export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | null = null
  return () =>
    (inFlight ??= fn().finally(() => {
      inFlight = null
    }))
}

export interface BinaryInstalls {
  ffmpeg(): Promise<string>
  fpcalc(): Promise<string>
  /**
   * The online kick-off's retry: ffmpeg, then fpcalc, joining any in flight, and an
   * ffmpeg update that offline kept from starting (#848), which nobody waits for.
   */
  retry(): Promise<void>
}

export function createBinaryInstalls(deps: {
  ensureFfmpeg: () => Promise<string>
  ensureFpcalc: () => Promise<string>
  updateFfmpeg: () => Promise<void>
  /** Registers what runs after every completed ffmpeg install. */
  onFfmpegInstalled: (listener: () => Promise<void>) => void
  resetH264Encoder: () => void
  refreshFfmpegStatus: () => Promise<unknown>
}): BinaryInstalls {
  // An install during the session, by Prepare for offline or by a reconnect
  // after a delete, can be another build than the one tested so far (#848).
  deps.onFfmpegInstalled(async () => {
    deps.resetH264Encoder()
    await deps.refreshFfmpegStatus()
  })
  const ffmpeg = singleFlight(deps.ensureFfmpeg)
  const fpcalc = singleFlight(deps.ensureFpcalc)
  return {
    ffmpeg,
    fpcalc,
    async retry() {
      await ffmpeg()
      void deps.updateFfmpeg()
      await fpcalc()
    }
  }
}
