// Which player an episode opens in (#827): the system's or the app's own, and
// in the app's own, whether mpv or Built-in plays the source.

import { VIDEO_EXT_RE } from '@shared/episode-files'

/** Plays inside the app. Everything that isn't the system player does. */
export function isInAppPlayer(mode: PlayerMode): boolean {
  return mode === 'builtin' || mode === 'mpv'
}

/** This app has mpv, whether or not it works: only then is it offered. */
export function hasMpv(status: MpvStatus): boolean {
  return status.state !== 'unsupported-platform' && status.state !== 'not-included'
}

/** Nothing known speaks against mpv. Loading it can still fail. */
export function canRunMpv(status: MpvStatus): boolean {
  return status.state === 'not-loaded' || status.state === 'available'
}

/** Why mpv can't run here, or '' while nothing speaks against it. */
export function mpvProblem(status: MpvStatus): string {
  if (status.state === 'unsupported-platform') return 'Only available on Windows (x64)'
  if (status.state === 'not-included') return "This build doesn't include mpv"
  if (status.state === 'failed') return status.reason
  return ''
}

/** Which engine of the app's own player plays a source. */
export function resolveEngine(source: {
  mode: PlayerMode
  status: MpvStatus
  /** '' is a stream. */
  filePath: string
  /** mpv has failed in this player, and the user went on in Built-in. */
  gaveUp: boolean
}): 'mpv' | 'builtin' {
  if (source.mode !== 'mpv' || !canRunMpv(source.status) || source.gaveUp) return 'builtin'
  return VIDEO_EXT_RE.test(source.filePath) ? 'mpv' : 'builtin'
}
