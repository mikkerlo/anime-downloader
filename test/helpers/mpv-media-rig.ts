// `MpvMedia` with everything behind it up to the native module: the port, the mpv
// process's session, and `FakeMpv` in place of mpv (#825).

import { fakeShaderLists } from './shader-lists'
import { MpvMedia } from '../../src/renderer/src/lib/mpv-media'
import { createMpvSession, type MpvSession } from '../../src/main/mpv-host/session'
import type { MpvIntent, MpvReport, MpvShadersOff } from '../../src/shared/mpv-protocol'
import { FakeMpv, type FakeMpvOptions } from './fake-mpv'

export interface MpvMediaRig {
  media: MpvMedia
  mpv: FakeMpv
  session: MpvSession
  /** A source change, with the open going through main as in the app. */
  load(path: string, subtitles?: string): number
  sent: MpvIntent[]
  reports: MpvReport[]
  dispose(): void
}

export function createMpvMediaRig(
  options: Omit<FakeMpvOptions, 'onEvent'> & {
    /** How long an open takes through main, and an intent or report over the port.
     *  Read each time, so a test can change them on the way. */
    mainMs?: number
    portMs?: number
    isRealEnd?: (missing: number) => Promise<boolean>
    onShadersOff?: (why: MpvShadersOff) => void
  }
): MpvMediaRig {
  const portMs = (): number => options.portMs ?? 1
  const sent: MpvIntent[] = []
  const reports: MpvReport[] = []
  const media = new MpvMedia({
    send: (intent) => {
      sent.push(intent)
      setTimeout(() => session.intent(intent), portMs())
    },
    queueTask: (task) => void setTimeout(task, 0),
    now: () => Date.now(),
    onShadersOff: options.onShadersOff,
    isRealEnd: options.isRealEnd
  })
  const mpv = new FakeMpv({ ...options, onEvent: (event) => session.event(event) })
  const session: MpvSession = createMpvSession({
    player: mpv,
    shaders: fakeShaderLists(),
    output: { width: 1920, height: 1080 },
    report: (report) => {
      reports.push(report)
      setTimeout(() => media.onReport(report), portMs())
    },
    now: () => Date.now()
  })
  return {
    media,
    mpv,
    session,
    sent,
    reports,
    load(path, subtitles) {
      const open = media.open()
      setTimeout(() => session.open(open, path, subtitles), options.mainMs ?? 3)
      return open
    },
    dispose: () => session.close()
  }
}
