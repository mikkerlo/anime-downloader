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
