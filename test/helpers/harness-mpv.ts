// A two-peer room's element on mpv (#830): the real `MpvMedia`, the mpv process's
// real session and `FakeMpv`, behind the surface of `HarnessVideo`. Pass
// `harnessMpv(...)` as `SeatPeerOptions.media`.
//
// Its events are dispatched in tasks of their own, as in the app, and not handed out
// by `tick()`. `wire()` binds them to the composable the way `PlayerView` does.

import type { PlayerMediaEvent } from '../../src/renderer/src/lib/player-media'
import type { SyncplayClient } from '../../src/renderer/src/composables/use-syncplay-client'
import { createMpvMediaRig, type MpvMediaRig } from './mpv-media-rig'
import type { HarnessVideo, HarnessVideoOptions, Peer } from './syncplay-two-peer'

export type MpvDelays = Partial<Parameters<typeof createMpvMediaRig>[0]>

export class HarnessMpv {
  rig!: MpvMediaRig
  readonly seekWrites: number[] = []
  readonly delivered: PlayerMediaEvent[] = []
  readonly loads: string[] = []
  readonly delays: Parameters<typeof createMpvMediaRig>[0]
  private listeners: [PlayerMediaEvent, () => void][] = []

  constructor(opts: HarnessVideoOptions, delays: MpvDelays) {
    const duration = opts.duration ?? 1440
    const files = new Proxy({}, { get: () => duration }) as Record<string, number>
    this.delays = { files, ...delays }
    this.start()
    this.reload(opts.src ?? 'harness://initial')
    if (opts.position) this.rig.media.currentTime = opts.position
    if (opts.paused !== false) this.rig.media.pause()
  }

  private start(): void {
    this.rig = createMpvMediaRig(this.delays)
    for (const [type, listener] of this.listeners) this.rig.media.addEventListener(type, listener)
  }

  wire(ui: SyncplayClient): void {
    const handlers: [PlayerMediaEvent, () => void][] = [
      ['play', ui.onLocalPlay],
      ['pause', ui.onLocalPause],
      ['seeked', ui.onVideoSeeked],
      ['loadedmetadata', ui.onVideoLoadedMetadata],
      ['timeupdate', ui.onVideoTimeUpdate],
      ['canplay', ui.onLocalCanPlay],
      ['waiting', ui.onVideoWaiting]
    ]
    this.listeners = handlers.map(([type, handler]) => [
      type,
      () => {
        this.delivered.push(type)
        handler()
      }
    ])
    for (const [type, listener] of this.listeners) this.rig.media.addEventListener(type, listener)
  }

  /** mpv's process is gone, and a new one takes its place, like Retry. */
  restart(): void {
    this.rig.dispose()
    this.rig.media.fail('the mpv process stopped')
    this.start()
    this.rig.load(this.loads.at(-1)!)
  }

  reload(src: string): void {
    this.loads.push(src)
    this.rig.load(src)
  }

  tick(): [] {
    return []
  }

  get currentTime(): number {
    return this.rig.media.currentTime
  }
  set currentTime(value: number) {
    this.seekWrites.push(value)
    this.rig.media.currentTime = value
  }
  get duration(): number {
    return this.rig.media.duration
  }
  get readyState(): number {
    return this.rig.media.readyState
  }
  get paused(): boolean {
    return this.rig.media.paused
  }
  get seeking(): boolean {
    return this.rig.media.seeking
  }
  get src(): string {
    return this.loads.at(-1)!
  }
  play(): Promise<void> {
    return this.rig.media.play()
  }
  pause(): void {
    this.rig.media.pause()
  }
}

export const harnessMpv =
  (delays: MpvDelays = {}) =>
  (opts: HarnessVideoOptions): HarnessVideo =>
    new HarnessMpv(opts, delays) as unknown as HarnessVideo

export const mpvOf = (peer: Peer): HarnessMpv | null =>
  (peer.el as unknown) instanceof HarnessMpv ? (peer.el as unknown as HarnessMpv) : null
