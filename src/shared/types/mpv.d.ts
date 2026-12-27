// Shared domain types — libmpv (#824). Ambient globals (see anime.d.ts header).

/** The `playerMode` setting. A version before `'mpv'` opens the system player for it (#827). */
type PlayerMode = 'system' | 'builtin' | 'mpv'

type MpvStatus =
  /** Only Windows x64 has libmpv. */
  | { state: 'unsupported-platform' }
  /** A Windows build made without the two files. */
  | { state: 'not-included' }
  /** The files are there and nothing has loaded them yet. */
  | { state: 'not-loaded' }
  | { state: 'failed'; reason: string }
  | {
      state: 'available'
      mpv: string
      ffmpeg: string
      /** The graphics adapter that drew the test picture. */
      adapter: string
      software: boolean
    }

/** `mpv:open` (#825). */
interface MpvOpenRequest {
  /** The page counts its opens; see `src/shared/mpv-protocol.ts`. */
  open: number
  path: string
  /** Subtitles from outside the file, as text. '' shows the file's own first track. */
  subtitles: string
  /** The picture's size in physical pixels. */
  width: number
  height: number
}

type MpvOpenResult =
  | { ok: true }
  /** `noStart`: mpv itself didn't start, so no other file will play either (#827). */
  | { ok: false; reason: string; noStart?: true }

/** A media key pressed while mpv plays (#836). */
type MpvMediaKey = 'play-pause' | 'stop' | 'next' | 'previous'
