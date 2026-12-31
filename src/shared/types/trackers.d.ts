// Shared domain types — list trackers (epic #688, #689).
// Ambient globals (see anime.d.ts header), so the renderer can name them later
// without an import. This is the only definition of `TrackerId`,
// `TrackerUser` and `TrackerErrorClass`; `src/main/trackers/types.ts` uses
// these global names and declares no copy.

// The trackers the app knows, in code. On a Shared Library drive the owner's
// provider is an open string, so this union never validates drive data.
type TrackerId = 'shikimori' | 'anilist' | 'mal'

// The signed-in account a tracker reports. `avatar` is null when the tracker
// has no picture; the sidebar chip falls back to the nickname's initial.
interface TrackerUser {
  id: number
  nickname: string
  avatar: string | null
}

// What a tracker error means to its callers. `docs/trackers.md` holds the
// policy each class implies (`TRACKER_ERROR_POLICY`).
type TrackerErrorClass = 'network' | 'auth' | 'config' | 'rate-limit' | 'server' | 'item'

// ---- The `tracker:*` IPC surface (#694) -------------------------------------
// Each reply and broadcast names its tracker. `raw` is Shikimori's persisted
// `shikimoriUserRates` row, present for `trackerId: 'shikimori'` only, for
// `useShikimoriStore().rates`.

// A rate in the app's values: Shikimori's six statuses, a 0-10 score.
interface TrackerRateValues {
  episodes: number
  status: ShikiUserRateStatus
  score: number
  rewatches: number
}

// A listed entry, normalized for reading: `src/main/trackers/types.ts`'s
// `TrackerRateEntry<TNative>` without `native`.
interface TrackerRateEntry {
  trackerId: TrackerId
  malId: number
  remoteId: number | null
  values: TrackerRateValues
  // In ms; null when the row has no timestamp or it doesn't parse.
  updatedAt: number | null
  anime: {
    title: string
    names?: TitleNames
    // The Home rail's pick (#698); `posterOriginal` is the largest image, for
    // the list page (#707).
    poster: string | null
    posterOriginal?: string | null
    kind: string | null
    episodes: number | null
    episodesAired: number | null
    status: string | null
  }
  smotretAnime: AnimeSearchResult | null
}

// `tracker:get-rate`. `values` is null when a connected tracker has no row for
// the title; `stale` when it came from the cached list (offline, or a failure
// a queued write survives). `mediaId` is the tracker's own media id where it
// isn't the MAL id: absent for Shikimori and MAL, AniList's from #703.
// `tracker:get-rate` always sets the three per-title signals (#705); only a
// result the renderer builds itself leaves them out. `queued`: the tracker's
// live queue holds an entry for the title. `unmapped`: a fresh negative
// `anilistIdMap` entry only (a cold map is not). `differs`: where this
// tracker's projection differs from the primary's, by main's shared rule;
// [] for the primary, for an unmapped title, and when the primary has no row.
interface TrackerRateResult {
  values: TrackerRateValues | null
  stale: boolean
  mediaId?: number
  queued?: boolean
  unmapped?: boolean
  differs?: SyncRateField[]
}

// `tracker:get-rates`. `queuedAfter` is the last queued `after` per MAL id in
// that tracker's live queue, for the renderer's pending overlay.
interface TrackerRatesSnapshot {
  trackerId: TrackerId
  entries: TrackerRateEntry[]
  queuedAfter: Record<number, TrackerRateValues>
  raw?: ShikiAnimeRateEntry[]
}

// `tracker:get-sync-status`: 6.x's `shikimori:get-sync-status` fields plus
// "Needs setup".
interface TrackerSyncStatus {
  state: 'idle' | 'syncing'
  queueLength: number
  lastSyncAt: number
  lastSyncError: string | null
  sessionExpired: boolean
  needsSetup: boolean
}

// One kept bucket. `ownerId` is the bucket key (the tracker's user id as a
// string), null for the unknown-account bucket.
interface TrackerParkedQueueSummary {
  trackerId: TrackerId
  ownerId: string | null
  nickname: string
  count: number
  parkedAt: number
}

interface TrackerUpdateRateOptions {
  // Write this tracker alone: no fan-out to the mirrors.
  only?: TrackerId
}

interface TrackerRateUpdatedEvent {
  trackerId: TrackerId
  entry: TrackerRateEntry
  raw?: ShikiAnimeRateEntry
}

interface TrackerRatesRefreshedEvent {
  trackerId: TrackerId
  entries: TrackerRateEntry[]
  raw?: ShikiAnimeRateEntry[]
}

interface TrackerSyncStatusEvent {
  trackerId: TrackerId
  status: TrackerSyncStatus
}

interface TrackerOfflineQueueChangedEvent {
  trackerId: TrackerId
  length: number
  queuedAfter: Record<number, TrackerRateValues>
}

// ---- Accounts, auth and logout (#695) ----------------------------------------

// One tracker's account, connected or not. "Connected" means `user` is set;
// `sessionExpired` means the user is kept and the credentials are cleared.
// `credentialState` is `'locked'` only after a real read failed to decrypt the
// stored blob (AniList, MAL); listing accounts never decrypts. `needsSetup` is
// MAL with no client ID saved, or the tracker's sync instance reporting a
// `config`-class failure.
interface TrackerAccount {
  trackerId: TrackerId
  user: TrackerUser | null
  hasCredentials: boolean
  sessionExpired: boolean
  needsSetup: boolean
  credentialState: 'none' | 'ok' | 'locked'
  // When the session ends, in ms, from a provider that knows it: AniList's
  // token `exp` (#703), absent when the token's payload couldn't be decoded.
  sessionExpiresAt?: number
}

// `tracker:list-accounts`, and the `tracker:accounts-changed` payload (#696).
// `primary` is resolved: the stored `trackerPrimary` when that tracker is
// connected, else the first connected one in `shikimori`, `anilist`, `mal`
// order, else null. `mirror` and `featureSources` are as stored
// (`trackerMirror`, `trackerFeatureSource`).
interface TrackerAccountsState {
  accounts: TrackerAccount[]
  primary: TrackerId | null
  mirror: Partial<Record<TrackerId, boolean>>
  featureSources: Partial<Record<TrackerFeature, TrackerId>>
  // The AniList and MyAnimeList cards (#703, #702): true in every build since
  // 7.0.0. Main always sends it; a payload without it reads as false.
  newTrackerCardsEnabled?: boolean
  // Connecting a second tracker (#701): true in every build since 7.0.0. While
  // false, a card for a tracker that isn't connected hides its Connect action
  // when another tracker is. Main always sends it; a payload without it reads
  // as false.
  secondTrackerEnabled?: boolean
  // The trackers main has a primary write path for (the fan-out's registered
  // writers), in `TrackerId` order: the only ones the primary picker offers.
  // Main always sends it; a payload without it reads as none.
  primaryCapable?: TrackerId[]
}

// What `tracker:begin-auth` and `tracker:complete-auth` resolve to.
// `open-failed` and `port-busy` resolve early and keep the attempt held, so a
// paste can still finish it; `port-busy` never opens the browser.
type TrackerAuthResult =
  | { status: 'connected'; account: TrackerAccount }
  | { status: 'cancelled' }
  | { status: 'error'; kind: TrackerErrorClass; message: string }
  | { status: 'offline' }
  | { status: 'needs-setup' }
  | { status: 'open-failed'; authorizeUrl: string }
  | { status: 'port-busy'; authorizeUrl: string }

// `tracker:get-client-config` / `tracker:set-client-config` (MAL only). The
// secret is never returned: `hasSecret` says whether one is stored.
interface TrackerClientConfig {
  clientId: string | null
  hasSecret: boolean
  // The one redirect URL the user registers, with main's loopback port (#702).
  redirectUri?: string
}

// `tracker:test-client-config` (MAL only, #702): the saved client ID against
// `GET /anime/1`. `kind` is the failure's class (`config` for a rejected ID,
// `network` when MyAnimeList can't be reached).
type TrackerTestClientConfigResult =
  | { ok: true }
  | { ok: false; kind: TrackerErrorClass; message: string }

// `secret`: a string stores one, null clears it, and leaving it out keeps it.
interface TrackerClientConfigInput {
  clientId: string
  secret?: string | null
}

interface TrackerLogoutOptions {
  // The live queue: `keep` (the default) parks it under the user, `discard` drops it.
  pending?: 'keep' | 'discard'
}

// ---- Primary, mirrors and feature sources (#696) -----------------------------

// `tracker:logout`. `needsPrimaryChoice` when the primary logged out and 2 or
// more trackers remain: `candidates` are the remaining connected ones in
// `shikimori`, `anilist`, `mal` order, and the first is already the primary.
interface TrackerLogoutResult {
  needsPrimaryChoice?: { candidates: TrackerId[] }
}

// A feature whose tracker `tracker:set-feature-source` can override. #706's
// `resolveFeatureSource` (`src/shared/trackers/feature-source.ts`) resolves it.
type TrackerFeature = 'calendar' | 'chronology' | 'forYou' | 'details' | 'airing'

// ---- Calendar (#709) ---------------------------------------------------------

// `tracker:get-calendar`: the resolved `calendar` source's calendar, in 6.x's
// `shikimori:get-calendar` shape, and which tracker it came from. With no
// source (no account, or MyAnimeList only) it is `trackerId: null` and empty.
type TrackerCalendarResult = ShikiSnapshotResult<CalendarEntry[]> & {
  trackerId: TrackerId | null
}

// ---- For You (#711) ----------------------------------------------------------

// `tracker:get-recommendations`'s argument. `force` rebuilds an AniList or
// MyAnimeList feed whatever its cache holds (the Refresh button); Shikimori
// ignores it.
interface TrackerGetRecommendationsOptions {
  force?: boolean
}

// The resolved `forYou` source's feed. `entries` is null when there is nothing
// to show (signed out, a failed build with no cache, or a build a logout
// dropped) and `[]` when there are no scored titles to seed from. With no account it is
// `trackerId: null`.
interface TrackerRecommendationsResult {
  trackerId: TrackerId | null
  entries: RecommendationEntry[] | null
}

// `tracker:recommendations-refreshed`: a background rebuild of one tracker's
// feed. The trackers store applies it only while that tracker is the source.
interface TrackerRecommendationsRefreshedEvent {
  trackerId: TrackerId
  entries: RecommendationEntry[]
}

// ---- Friends (#712) ----------------------------------------------------------
// One merged Friends page: every connected tracker with `getFriends` in the
// capability matrix (Shikimori and AniList) contributes. People are not
// de-duplicated across trackers.

// How one source's read went. `error` is the message of a failed fetch, or of
// an expired session (`sessionExpired`), beside whatever the cache still
// served for it.
interface TrackerFriendsSourceState {
  status: 'ok' | 'error'
  error?: string
  sessionExpired?: boolean
}

// A friend card. Shikimori's is `ShikiFriendCard` plus `source` and
// `presence: true`. AniList's (a followed user) has no presence (`online`
// false, `lastOnlineAt` null), no `mutual` and no `watching`, and its `mean`
// is on the 0–10 scale.
interface TrackerFriendCard {
  source: TrackerId
  id: number
  nickname: string
  avatar: string
  presence: boolean
  lastOnlineAt: string | null
  online: boolean
  titles: number
  mean: number
  mutual: number | null
  watching: ShikiFriendWatching | null
}

// `tracker:get-friends`: the merged cards (Shikimori's, then AniList's) and
// each contributing source's state. No source: `{ cards: [], sources: {} }`.
interface TrackerFriendsResult {
  cards: TrackerFriendCard[]
  sources: Partial<Record<TrackerId, TrackerFriendsSourceState>>
}

// `tracker:friends-refreshed`: one source's cards after a background refresh.
interface TrackerFriendsRefreshedEvent {
  trackerId: TrackerId
  cards: TrackerFriendCard[]
}

// One activity item. Shikimori's keeps every `ShikiFriendActivityEntry` field
// but `description`, which becomes `action`. An AniList item whose media has no
// MAL id has `malId: null` and no smotret join, so it links to AniList only.
// `action` is parsed in main (`trackers/history-actions.ts`); no item carries
// tracker HTML (#868). `friendUrl` and `titleUrl` are the source's pages.
interface TrackerFriendActivityEntry {
  source: TrackerId
  friendId: number
  friendNickname: string
  friendAvatar: string
  malId: number | null
  animeName: string
  names?: TitleNames
  animeImage: string
  action: TrackerHistoryAction
  createdAt: string
  smotretAnime: AnimeSearchResult | null
  friendUrl: string
  titleUrl: string | null
}

// One source's activity: its own snapshot result, and its state.
type TrackerFriendsActivitySource = ShikiSnapshotResult<TrackerFriendActivityEntry[]> &
  TrackerFriendsSourceState

// `tracker:get-friends-activity`: every source's feed merged newest first.
// `stale` when any contributing source is; `fetchedAt` is then the oldest
// stale source's, and null when none of them has a snapshot.
type TrackerFriendsActivityResult = ShikiSnapshotResult<TrackerFriendActivityEntry[]> & {
  sources: Partial<Record<TrackerId, TrackerFriendsActivitySource>>
}

// What one row of a tracker's own history did (#864), parsed in main
// (`trackers/history-actions.ts`), so the page never sees tracker HTML.
// `episodes` is empty when AniList gave no usable progress; `episode-count` is
// Shikimori's "N episodes watched"; `other` is plain text.
type TrackerHistoryAction =
  | { kind: 'added' }
  | { kind: 'removed' }
  | { kind: 'status'; status: ShikiUserRateStatus; atEpisode?: number }
  | { kind: 'episodes'; episodes: number[]; rewatch?: boolean }
  | { kind: 'episode-range'; from: number; to: number; rewatch?: boolean }
  | { kind: 'episode-count'; count: number }
  | { kind: 'completed-all'; rewatch?: boolean }
  | { kind: 'episodes-reset' }
  | { kind: 'rated'; score: number }
  | { kind: 'score-changed'; from: number; to: number }
  | { kind: 'score-removed' }
  | { kind: 'completed-rated'; score: number }
  | { kind: 'other'; text: string }

// One row of a tracker's own history. `id` is the tracker's row id: Shikimori
// edits a row in place, so the same id can come back with another action.
interface TrackerHistoryEntry {
  source: TrackerId
  id: number
  createdAt: string
  action: TrackerHistoryAction
  malId: number | null
  animeName: string
  names?: TitleNames
  animeImage: string
  smotretAnime: AnimeSearchResult | null
  titleUrl: string | null
}

// `tracker:get-history`: one page of one tracker's history. A snapshot is
// always page 1, with `stale: true` and `hasMore: false`: what follows it is unknown.
type TrackerHistoryResult = ShikiSnapshotResult<TrackerHistoryEntry[]> &
  TrackerFriendsSourceState & { trackerId: TrackerId; page: number; hasMore: boolean }

// A friend's rate on one title. `score` is 0–10 (AniList's POINT_100 / 10);
// 0 means unscored.
interface TrackerFriendRate {
  source: TrackerId
  nickname: string
  avatar: string
  status: ShikiUserRateStatus
  score: number
  episodes: number
}

// `tracker:get-friends-rates(malId)`: one list per contributing source, in
// `shikimori`, `anilist` order.
interface TrackerFriendRates extends TrackerFriendsSourceState {
  source: TrackerId
  rates: TrackerFriendRate[]
}

// ---- Details (#706) ----------------------------------------------------------

// A title's details from a non-Shikimori tracker, normalized: what
// `tracker:get-details` returns and `tracker:details-updated` carries.
// `description` is plain text. `status` is in Shikimori's words, as rate
// statuses are: `released` is a finished show; null is unknown.
interface TrackerDetails {
  description: string | null
  genres: string[]
  status: 'anons' | 'ongoing' | 'released' | null
  episodes: number | null
  episodesAired: number | null
  kind: string | null
  // The title's community score on the 0–10 scale (#772); null is unscored.
  communityScore: number | null
}

// `tracker:details-updated`: a write into AniList's or MyAnimeList's details
// cache. Shikimori's stay on `shikimori:anime-details-updated`.
interface TrackerDetailsUpdatedEvent {
  trackerId: TrackerId
  malId: number
  details: TrackerDetails
}

interface TrackerSetMirrorOptions {
  // Switching off: without it nothing changes and the count comes back.
  confirm?: boolean
}

// `tracker:set-mirror`. `applied` is whether the toggle was written; a call
// that matches the stored toggle is `{ applied: false }`. Off without
// `confirm`: `pendingMirrorChanges`, the live `via: 'mirror'` count. Off with
// `confirm`: `discarded`, the count actually removed, which can be smaller or
// larger than the count shown; a discard that failed after the toggle was
// written is `{ applied: true, discarded: 0 }`, since the toggle is off either
// way. On: `offerReconcile: true`.
interface TrackerSetMirrorResult {
  applied: boolean
  pendingMirrorChanges?: number
  discarded?: number
  offerReconcile?: boolean
}

// ---- The reconcile review (#708) ---------------------------------------------
// The tracker under review ("other": just connected, or its mirror switched
// back on) against the current primary. Main holds the review per tracker for
// the session; nothing about it is stored.

// A row's choice. `primary` / `other`: which side wins a `differs` row.
// `add-to-other` / `add-to-primary`: copy a one-side title across. `remove`:
// delete the reviewed tracker's entry (only where its provider can). "Skip" is
// not a choice main holds: a skipped row is simply not sent.
type TrackerReconcileChoice = 'primary' | 'other' | 'add-to-other' | 'add-to-primary' | 'remove'

// One decision as the sheet sends it. `fields` are the fields it decides (a
// `differs` row's differing fields; ignored for an add or a remove), and
// `values` the winner's values as shown: what the user decided on. `loser` is
// a `differs` choice's other side as shown (null for an add or a remove): if
// either side moved by the time its page is queued, the row comes back.
interface TrackerReconcileDecision {
  malId: number
  choice: TrackerReconcileChoice
  fields: SyncRateField[]
  values: TrackerRateValues
  loser: TrackerRateValues | null
}

// One row. `key` is `mal:<id>`, or `unkeyed:<n>` for a listed entry with no
// MAL id. `primary` / `other` are each side's projected values (null with no
// entry). `fields`: a `differs` row's differing fields. `reason`: an
// `unmatched` row's (`not-on-<tracker>`, `no-mal-id`). `error`: a pending
// lookup's or a failed remove's. `decision`: held, its page not queued yet.
// `returned`: an apply-time recompute put the row back to undecided.
interface TrackerReconcileRow {
  key: string
  malId: number | null
  category: 'differs' | 'only-primary' | 'only-other' | 'unmatched' | 'pending-lookup'
  title: string
  names?: TitleNames
  poster: string | null
  primary: TrackerRateValues | null
  other: TrackerRateValues | null
  fields: SyncRateField[]
  reason?: string
  error?: string | null
  decision?: TrackerReconcileChoice
  returned?: boolean
}

// The winners queued to one tracker. `sent` of `total` have settled; `failed`
// will not be sent (a dropped item, a failed remove: each row carries its
// error); `etaMs` is null for a target with no limiter rate (Shikimori, MAL).
// `error` is why its pages are paused (rate limited, session expired,
// offline), else null. `settled` (#774): no page is running and nothing it
// queued is unsettled, the condition its `final` progress event is sent on.
interface TrackerReconcileTarget {
  trackerId: TrackerId
  sent: number
  failed: number
  total: number
  etaMs: number | null
  error: string | null
  settled: boolean
}

// `tracker:reconcile-start` / `-get` / `-apply`. `phase` is `reading` while
// the reviewed list (and any id-map lookups) is read. `canRemove` says whether
// the reviewed tracker's provider can delete (never Shikimori).
interface TrackerReconcileState {
  trackerId: TrackerId
  primary: TrackerId
  phase: 'reading' | 'ready'
  readError: string | null
  canRemove: boolean
  rows: TrackerReconcileRow[]
  targets: TrackerReconcileTarget[]
}

// `tracker:reconcile-progress`. `read`: the list read and the id-map lookups.
// `apply`: one target's winners (`target`), with `etaMs` null where that
// target has no limiter rate. Apply events only (#774): `failed` is the
// target's not-sent count, `queued` its winners in the live queue not settled
// yet, and `final` marks the last event of a run, once nothing is in flight.
interface TrackerReconcileProgressEvent {
  trackerId: TrackerId
  phase: 'read' | 'apply'
  done: number
  total: number
  etaMs: number | null
  target?: TrackerId
  failed?: number
  queued?: number
  final?: true
}
