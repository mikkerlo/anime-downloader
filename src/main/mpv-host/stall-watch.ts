// Whether playback has stopped without mpv saying so (#836). Asked once a second
// while mpv should be playing.

const LIMIT_MS = 5000
/** Checks this far apart mean that the PC slept in between. */
const GAP_MS = 3000

export interface Progress {
  /** mpv's clock. */
  time: number
  /** Frames the page has taken and shown. */
  shown: number
  /** Frames there was no texture for, or that the page couldn't use. */
  lost: number
}

export interface StallWatch {
  /** A pause, a seek, a hidden window: whatever stood still before doesn't count. */
  restart(): void
  /**
   * `clock`: mpv stands still. `picture`: mpv plays on and none of its frames
   * reaches the page. One picture held for long, as in a file with a variable
   * frame rate, is neither: then no frame is lost.
   */
  check(progress: Progress): 'clock' | 'picture' | null
}

export function createStallWatch(now: () => number): StallWatch {
  let clock: { at: number; time: number } | null = null
  let picture: { at: number; shown: number; lost: number } | null = null
  let last = -Infinity
  return {
    restart() {
      clock = picture = null
    },
    check({ time, shown, lost }) {
      const at = now()
      if (at - last > GAP_MS) clock = picture = null
      last = at
      if (clock?.time !== time) clock = { at, time }
      // Counted from the first lost frame after the last shown one.
      if (picture?.shown !== shown || lost === picture.lost) picture = { at, shown, lost }
      if (at - clock.at >= LIMIT_MS) return 'clock'
      return at - picture.at >= LIMIT_MS ? 'picture' : null
    }
  }
}
