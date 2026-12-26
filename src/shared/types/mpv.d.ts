// Shared domain types — libmpv (#824). Ambient globals (see anime.d.ts header).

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

type MpvOpenResult = { ok: true } | { ok: false; reason: string }

/** A media key pressed while mpv plays (#836). */
type MpvMediaKey = 'play-pause' | 'stop' | 'next' | 'previous'
