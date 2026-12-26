// The JavaScript side of native/mpv/src/addon.rs, kept in step by hand.

/** Which graphics adapter to draw on. Empty: Windows' first one. */
export interface MpvAdapter {
  /** The software device, for CI without a graphics card. */
  software?: boolean
  vendorId?: number
  deviceId?: number
  subSysId?: number
  revision?: number
}

export interface MpvAdapterInfo {
  name: string
  /** `high,low` in decimal. */
  luid: string
  software: boolean
}

export interface MpvFrame {
  /** Counts up with every size or device change. See `ringPassed`. */
  ring: number
  slot: number
  /** The texture's NT handle, as a value in the page's process. */
  handle: bigint
  width: number
  height: number
  seq: number
}

export type MpvEvent =
  | { type: 'reply'; id: number; error?: string }
  /** `json` is the property's value as JSON, `null` when it has none. */
  | { type: 'property'; name: string; json: string }
  | { type: 'start-file'; entry: number }
  | { type: 'file-loaded' | 'seek' | 'playback-restart' | 'overflow' | 'shutdown' }
  /** `reason`: 0 end, 2 stopped, 3 quit, 4 error, 5 redirected. */
  | { type: 'end-file'; entry: number; reason: number; error?: string }
  | { type: 'log'; level: string; name: string; text: string }
  /** The page's process has ended. Nothing is sent until the next `attachPage`. */
  | { type: 'page-lost' }
  /** Nothing more is drawn until `rebuild`. */
  | { type: 'render-failed'; error: string }

export interface MpvConfig {
  library: string
  /**
   * `[name, value]` pairs, set in this order before mpv starts. A name that begins
   * with `?` may be unknown to the library: a build without scripts has no option
   * to switch them off.
   */
  options: [string, string][]
  adapter?: MpvAdapter
  width: number
  height: number
}

export class MpvPlayer {
  constructor(
    config: MpvConfig,
    onFrame: (frame: MpvFrame) => void,
    onEvent: (event: MpvEvent) => void
  )
  readonly adapter: MpvAdapterInfo
  /**
   * Sends frames to this process from now on. Starts as visible. Call it once for
   * each player: a frame of an earlier page can still be on its way to `onFrame`,
   * doesn't say which page it is for, and its handle is closed.
   */
  attachPage(pid: number): void
  /** The page reloaded or closed its port: closes every handle in its process. */
  detachPage(): void
  // `detachPage`, `release`, `ringPassed`, `resize` and `setVisible` do nothing on a
  // closed player: the page's last messages may arrive after `close`. The others throw.
  /** The page has finished with a texture. */
  release(ring: number, slot: number): void
  /** The page has received a frame of this ring, so none of an older one can follow. */
  ringPassed(ring: number): void
  resize(width: number, height: number): void
  setVisible(visible: boolean): void
  /** Moves to a new graphics device. Playback continues where it is. */
  rebuild(adapter?: MpvAdapter): MpvAdapterInfo
  /** A `reply` event follows when `id` is given. */
  command(args: string[], id?: number): void
  setProperty(name: string, value: string, id?: number): void
  /** The value as JSON. */
  getProperty(name: string): string
  observe(name: string): void
  stats(): { delivered: number; skipped: number; remoteHandles: number }
  /** Returns once mpv has let go of its files. Safe to call twice. */
  close(): void
}

export function versions(library: string): { mpv: string; ffmpeg: string; configuration: string }

/** Draws a generated picture and reads it back through a second device. */
export function selfTest(
  library: string,
  adapter?: MpvAdapter
): { adapter: string; software: boolean; frames: number; colors: number }
