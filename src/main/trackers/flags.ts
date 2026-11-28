// Build flags for the trackers epic (#688). Each is a function of
// `app.isPackaged`, called once by `index.ts` and passed through `AppDeps`, so
// a test flips it by building deps instead of re-mocking `electron`. Since
// 7.0.0 both are on in every build; the seam stays so that turning one back
// off for packaged builds is `return !isPackaged` again.

/**
 * The AniList (#703) and MyAnimeList (#702) cards: on in every build since
 * 7.0.0, once #698 (T4b), #699 (T4c) and #704 (T8a) had landed. While it is
 * off, main refuses `tracker:begin-auth` and `tracker:complete-auth` for both.
 */
export function newTrackerCardsEnabled(_isPackaged: boolean): boolean {
  return true
}

/**
 * Connecting a second tracker (#701): on in every build since 7.0.0, once
 * #708 (T10) had shipped the review and #698, #699, #704, #705, #706, #714 and
 * #716 had landed. While it is off, a sign-in for one tracker is refused when
 * another tracker has a user; a reconnect of the same tracker isn't a second
 * tracker. Main checks it when an attempt begins (`tracker:begin-auth`,
 * `shikimori:get-auth-url`) and again when a login commits
 * (`trackers/lifecycle.ts`), since an attempt stays open after its `BEGIN`
 * resolves.
 */
export function secondTrackerEnabled(_isPackaged: boolean): boolean {
  return true
}

export const SECOND_TRACKER_REFUSAL = "Connecting a second tracker isn't available yet"

/** What a refused sign-in rejects with; the attempt reports it as an `auth` error. */
export class SecondTrackerRefusedError extends Error {
  constructor() {
    super(SECOND_TRACKER_REFUSAL)
    this.name = 'SecondTrackerRefusedError'
  }
}

const IDS: readonly TrackerId[] = ['shikimori', 'anilist', 'mal']

/**
 * Throws `SecondTrackerRefusedError` when the flag is off and a tracker other
 * than `trackerId` has a user (`isConnected`, the "user set" rule).
 */
export function assertMayConnect(
  enabled: boolean,
  trackerId: TrackerId,
  isConnected: (id: TrackerId) => boolean
): void {
  if (enabled) return
  if (IDS.some((other) => other !== trackerId && isConnected(other))) {
    throw new SecondTrackerRefusedError()
  }
}
