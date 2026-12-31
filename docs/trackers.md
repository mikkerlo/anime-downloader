# Trackers

The app keeps your list on a tracker: Shikimori, AniList or MyAnimeList, one
of them the primary and the others mirrors (epic #688). #689 (T0) defines the
seam every tracker plugs into, the error taxonomy, and the canonical
vocabulary. #691 (T2a) routes the Shikimori sync service through it, as the
first instance of the generic tracker sync service ([below](#the-sync-service)),
and Shikimori's behaviour does not change (the 6.0.21 goldens in
`docs/testing.md` hold it). This page is the generic material, including the
queue, drain, parking, snapshot and auto-download rules that #717 moved here
from [Shikimori](./shikimori.md), which keeps what is Shikimori's own.

## The seam: `TrackerProvider`

`src/main/trackers/types.ts` defines `TrackerProvider<TSession, TNative, TRate =
unknown>`. `TSession` is the provider's session, `TNative` its list row, and
`TRate` its single-entry rate (what `getEntry` and `upsertEntry` return, as
`native`; code that only lists can leave it `unknown`).

- **`auth(): Promise<TSession>`** returns the provider's session. Shikimori's is
  `ShikimoriSession = { token, userId }`; AniList and MyAnimeList define theirs
  in #703 (T7) and #702 (T6). A refresh failure throws what the provider's
  refresh throws.
- **Every data member takes that session first:** `listEntries(session, opts?)`,
  `getEntry(session, ref)`, `upsertEntry(session, ref, values, changedFields)`,
  and the optional `deleteEntry(session, ref)`, which only reconcile's "remove"
  (#708, T10) uses. `getEntry`, `upsertEntry` and `deleteEntry` take an
  optional last `TrackerCallOptions` (`{ priority: 'reconcile' }` for the
  review's requests); `listEntries`' options take it too, with `onUnkeyed`.
  `upsertEntry` creates the entry when `ref.remoteId` is null
  and updates it otherwise. `changedFields` names what the user changed; a
  provider may still send every field, and Shikimori does (today's behaviour).
- **Members with no session:** `getUser(token)`, which is what produces the
  `userId` a session carries (sign-in), and `classifyError(err)`, which is pure.
- **Session pinning.** A caller takes one session from `auth()` and passes it to
  every data call of a run; the drain pins it for the whole run. An adapter
  never re-reads its credentials or its user inside a data member. That is what
  keeps an in-flight item on the old account after an account switch (#588): if
  a member re-read the store, a switch mid-drain would send A's item with B's
  token. The drain reads the owner once (`services/trackers/sync.ts:505`) and
  takes its session once (`services/trackers/sync.ts:514-516`), and keeps both
  for the run.
- **Capabilities** are optional members, and `TrackerCapabilities` says which a
  provider has: `getAiringInfo`, `getCalendar`, `getRelated`,
  `getRecommendations`, `getDetails`, `getFriends`, `getFriendsActivity`,
  `getFriendsRates`. Each is implemented, and its signature finished, by the
  slice that consumes it (T11a–d, T12).
  - **Reads that need the user's auth or list take the session first:**
    `getFriends`, `getFriendsActivity`, `getFriendsRates`.
  - **Public reads by id take no session:** `getRelated` (and AniList's
    `getRelatedBatch`), `getDetails`, `getCalendar`, `getRecommendations` (the
    caller reads the seeds from the source tracker's rate cache and passes their
    ids) and `getAiringInfo` (cache-first; its network read is public). A public
    read acts on no account, so there is nothing to pin. A capability that needs
    a list on a cold cache gets it from the tracker's sync instance, which holds
    the session.
- **`TrackerRef`** is `{ malId, remoteId }`: the MAL id and the tracker's own id
  for the user's entry (Shikimori's rate id), null when there is no entry yet.
- **`TrackerUser`** is `{ id: number, nickname: string, avatar: string | null }`,
  ambient in `src/shared/types/trackers.d.ts` with `TrackerId` and
  `TrackerErrorClass` (their only definitions, so the renderer can name them
  without an import). A tracker with no picture gives `avatar: null`, and the
  sidebar chip falls back to the nickname's initial. On a drive `owner.provider`
  is an open string, so `TrackerId` never validates drive data.

### `TrackerRateEntry`: the listed entry

`listEntries` returns `TrackerRateEntry<TNative>`, a read-side-only normalized
entry: `{ trackerId, malId, remoteId, values, updatedAt, anime: { title, poster,
kind, episodes, episodesAired, status }, smotretAnime, native }`.

- **`native` is the provider's own row, untouched.** The normalized fields are
  lossy, so whatever must be written back exactly is built from `native`.
  Shikimori's rate cache (`CachedRateEntry`, `lib/shikimori-rate-cache.ts`)
  needs the whole `shikiAnime` block and the row's `updated_at`; T2a's codec
  passes the `native` rows through `buildRateCacheEntries` so
  `shikimoriUserRates` keeps its bytes. The normalized block is never written
  into `shikimoriUserRates`.
- **`updatedAt` is in ms, and `null`** when the row has no timestamp or it
  doesn't parse. Never `NaN`.
- **`smotretAnime`** is the smotret catalog join (`lookupByMalIds`), as the rate
  refresh does it today; null for a title the catalog doesn't have. Every
  provider shares one lookup (`createMalIdLookup`, `src/main/lib/mal-id-lookup.ts`,
  #744): `malIdMap` hits come from the cache and only the uncached ids go to
  smotret. A smotret failure doesn't fail the list read: the uncached ids are
  `null` for that read and nothing is cached for them, so the next successful
  lookup fills them in; the cache hits keep their join.
- **Shikimori's `anime.title` is `russian || name`**, the app's display rule;
  `name` stays available as `native.anime.name`.
- **`anime.names`** (#859) holds the smotret join's names, then what the
  tracker has for a missing one (`mergeNames`): Shikimori's `russian` and
  `name`, AniList's `romaji` and `english`, MyAnimeList's `title` as romaji.
  `title` stays the one string caches always had. What main builds from an
  entry (calendar, For You, friends, related, reconcile) carries `names` too,
  and the screen picks one. A payload cached before this has no `names` and
  shows its string until it is refreshed.
- **`anime.poster` is an absolute URL, or null.** Shikimori's is the Home
  rail's pick (#698): `preview`, then `x96`, then `original`, with a relative
  path prefixed with `SHIKIMORI_ORIGIN`. AniList's and MAL's are absolute
  already, so continue-watching uses the poster as it is.
- **`anime.posterOriginal` (optional) is the provider's largest image** (#707),
  absolute, for the list page, which reads it before `poster`. Shikimori's is
  `image.original`, made absolute the same way, so the list page keeps the
  poster 6.0.21's `ShikimoriView` showed while the Home rail keeps its
  preview-first pick. AniList's is `coverImage.large`, and MAL's is
  `main_picture.large`, else `medium`. Both are the same as their `poster`,
  because no query asks for a bigger image.

### The primary's entries: `primaryEntries()`

`trackerRates.primaryEntries()` (#698, `services/trackers/rates.ts`, passed to
the routers as `AppDeps.primaryEntries`) is what the Home rail
(`home:get-continue-watching`) and local search (`search:local`) read: the
primary's rate cache, each row through its codec's `entryOf`, with the cached
row itself as `native`. It writes nothing, and it is `[]` with no primary or
for a primary whose instance hasn't landed. For a Shikimori primary it reads
`shikimoriUserRates`, and both replies stay byte-identical to 6.x's, legacy
rows included (`test/ipc/t4b-golden.test.ts`).

- **Continue-watching keeps Shikimori's own `malId` pick.** For a
  `trackerId: 'shikimori'` entry its two `malIdMap` joins, the name lookup and
  the emitted `malId` read `native.rate.target_id`, which a row cached by an
  older version can lack. Every other tracker uses the entry's `malId`.
- **Local search uses the entry's `malId`**, which for Shikimori is
  `target_id ?? shikiAnime.id`, the fallback it applied itself before.
- **Missing clocks.** Continue-watching treats a `null` or `0` `updatedAt` as
  missing, as 6.x's truthiness checks did.

### The Shikimori adapter

`src/main/trackers/shikimori.provider.ts` (`createShikimoriProvider({ store,
lookupByMalIds?, refreshDetails? })`) wraps `src/main/shikimori.ts` and adds no
behaviour. Its one capability member, `getAiringInfo` (#706), is the
auto-downloader's cache-first details read, moved here unchanged. Every
member calls the same function with the same positional arguments as today's
call sites, taken from the session it is given, through the module namespace
(so a `vi.mock` of `src/main/shikimori` intercepts it). `auth()` reads
`shikimoriUser` first and then awaits `ensureFreshToken(store)`, the drain's
order, so `session.userId` is the account the token was refreshed for; a null
user throws `Not logged in to Shikimori` after the refresh.

## Error taxonomy

`classifyError` sorts every tracker error into one class:
`network | auth | config | rate-limit | server | item`.

`src/main/trackers/errors.ts` is a **leaf module**: the class list, the
`TrackerApiError` base class (tracker id, HTTP status, scrubbed body) that the
AniList and MyAnimeList clients throw, and the policy table below as data
(`TRACKER_ERROR_POLICY`). It imports nothing from `lib/` or from a provider.
`lib/errors.ts` imports `TrackerApiError` so `isNetworkError` excludes it as it
excludes `ShikiApiError`; otherwise `errorCode` walking `cause` could classify
an API error as a network error.

### What each class implies

The drain ([the sync service](#the-sync-service), #691) implements this table,
reading `TRACKER_ERROR_POLICY` (`services/trackers/sync.ts:683-684`):

| Class | The drain | The queue entry | Also |
|---|---|---|---|
| `network` | aborts | kept | |
| `auth` | aborts | kept | on an `auth()` failure: stop the timer when the session is gone (Shikimori: `instanceof ShikiAuthError`, `services/trackers/sync.ts:537`); after an account switch, the failure belongs to the previous account and is ignored, and the drain re-kicks (`services/trackers/sync.ts:521-524`) |
| `rate-limit` | aborts | kept | |
| `server` | continues with the next item | kept; dropped once that item has seen 24 h of server errors | |
| `item` | continues with the next item | dropped immediately | |
| `config` | aborts | kept | sets the tracker's "Needs setup" state |

- For Shikimori this is the 6.x drain, decision for decision. `network`, `auth`
  (401/403) and `rate-limit` (429) abort (`services/trackers/sync.ts:688-703`).
  A 5xx keeps the item and moves on until `recordConsumedServerError`
  (`services/trackers/sync.ts:365-389`) reports that item's 24 h window has
  expired, and then drops it (`services/trackers/sync.ts:705-723`). Anything
  else drops (`services/trackers/sync.ts:725-727`). Shikimori never produces
  `config`.
- `item` is the only class that drops on the first error; `server` drops only
  after the 24 h window.
- **`lastSyncError` per class**, written only while the item's owner is still
  signed in: `auth` and `config` write the error's message, `rate-limit` writes
  `<Tracker> rate limit — will retry`, a kept `server` item writes `<Tracker>
  server error — will retry`, and `network` writes nothing.
- **The `auth()` failure path** (the token step,
  `services/trackers/sync.ts:517-539`). A failure there has no item, so whatever
  its class it aborts the run and leaves the queue untouched. In order:
  1. The account-switch check runs first, for every class: if the owner changed
     since the drain started, the error is dropped silently, with no
     `lastSyncError` and no timer change, and the drain re-kicks
     (`services/trackers/sync.ts:521-524`).
  2. Otherwise `lastSyncError` is set only for a failure that is not
     `network`-class (`services/trackers/sync.ts:527-530`).
  3. A `config`-class failure sets "Needs setup" (`services/trackers/sync.ts:532`),
     so MyAnimeList's `invalid_client` on refresh parks the queue instead of
     refreshing again on every tick.
  4. The timer stops only when the session is gone (the provider's
     `isSessionGone`, `services/trackers/sync.ts:537`). For Shikimori that is
     `instanceof ShikiAuthError`, which is narrower than the `auth` class: a
     plain `ShikiApiError(403)` from the refresh endpoint classifies as `auth`
     but leaves the timer running, as in 6.x.

### The classifiers

Each classifier lives beside its adapter, not in `errors.ts`: it needs
`isNetworkError` and its client's error class, and `lib/errors.ts` imports
`errors.ts`, so a classifier inside the leaf would close a cycle.

- **Shikimori** (`src/main/trackers/shikimori.errors.ts`) mirrors the 6.x
  drain's branches in their order, which the generic drain now applies through
  the class (`services/trackers/sync.ts:681-729`); the first matching row wins,
  and it never returns `config`:
  1. `network`: `isNetworkError`, which is false for any `ShikiApiError`, even
     one whose `cause` carries a network code.
  2. `auth`: `instanceof ShikiAuthError`, **whatever its status**.
     `ensureFreshToken` re-throws the refresh's own status, and an
     `invalid_grant` expiry is a 400; the class is discriminated by call site,
     never by status. It only comes out of `auth()`, never the item loop.
  3. `auth`: any other `ShikiApiError` with status 401 or 403.
  4. `rate-limit`: 429.
  5. `server`: 5xx.
  6. `item`: everything else.
- **AniList** (`src/main/trackers/anilist/classify.ts`; #703, T7, extends it
  against the fixtures under `test/fixtures/anilist/`). A 200 can still carry
  `errors`, so the body is always checked and `errors[0].status` decides when
  it is there.
  - `network`: the fetch threw, timed out, or `OfflineError`.
  - `auth`: HTTP 401, any `errors[].status` 401, or an `Invalid token` message
    **whatever its status** (a revoked token answers HTTP 400 with
    `errors[0].status` 400, so a status-only read would drop every queued entry
    one at a time; the truncated-paste shape is unverified). Also `auth()`'s
    session-gone error and the limiter's dead-token rejection.
  - `rate-limit`: 403 (AniList answers 403 when the API is down, so every
    request fails; under `server` the drain would keep sending and drop the
    whole queue after 24 h) and a 429 after the limiter's retries.
  - `server`: 5xx. `item`: any other 4xx, a 404 on a write, and a successful
    id-map lookup that omitted the title. Two 404s aren't errors: `MediaList`'s
    (`getEntry` → null) and `DeleteMediaListEntry`'s (already gone).
  - AniList never produces `config`: the client ID is embedded, and the
    implicit grant has no client check at use time.
- **MyAnimeList** (`src/main/trackers/mal/classify.ts`; #702, T6, extended it):
  - `network`: as above, plus `MalSessionChangedError` (a login or logout
    landed while `auth()` read the vault: not the account's failure).
  - `auth`: `MalSessionGoneError` (the refresh's `invalid_grant`, nothing
    stored, or a locked blob), any body with `invalid_grant` (a reused code on
    the exchange is an attempt error, never "Session expired"), and 401
    (`invalid_token`, after the one refresh-and-retry).
  - `config`: `MalConfigError` (no client ID saved, a locked client secret),
    `invalid_client` on refresh, and 400 "Invalid client id".
  - 403: a body containing "DoS detected" (Akamai throttling) is transient,
    `rate-limit`; any other 403 (`forbidden`, a missing or blocked client
    header, or a body it doesn't recognise) is `config`.
  - `rate-limit`: 429 too (MAL sends no rate-limit headers; before #702 a 429
    fell through to `item` and dropped the entry).
  - `server`: 5xx. `item`: any other 4xx.

## The sync service

`src/main/services/trackers/sync.ts` (#691, T2a) holds the offline queue, its
drain, the sync timer, the error policy above, parking and the rate cache, for
one tracker: `createTrackerSyncService(provider, keys, deps)`.

- **One instance per tracker whose provider has landed**, each with its own
  keys (a `trackers/keys.ts` map) and its own closure state: the timer, the
  drain single-flight, the queue lock, `lastSyncAt` / `lastSyncError`, the
  settled listeners and "Needs setup". Its lifetime isn't tied to sign-in
  (#694). Being connected is the filter for draining: a run starts only when
  the `credentials` and `user` keys are set (a blob's presence; the drain never
  reads the vault), so a signed-out instance never drains. A failure on one
  instance never reaches another's queue, status or timer.
- **Shikimori's instance** is built by `createShikimoriSyncService(deps)`
  (`services/shikimori-sync`), with `createShikimoriProvider` and
  `SHIKIMORI_KEYS`. The wrapper adds the Shikimori-only extras (the details
  prefetch, the calendar and friends-activity snapshots, the recommendations
  cache), and `ShikimoriSyncService` is unchanged: `syncShikimoriQueue` is the
  generic drain.
- **The provider** is a `TrackerSyncProvider` (`trackers/types.ts`): the seam
  plus its rate-cache codec (`rateCache`) and the token step's "the session is
  gone" predicate (`isSessionGone`).
- **The session is pinned.** Each run calls `provider.auth()` once, in the same
  synchronous step as the owner read, and passes that session first to every
  `getEntry` / `upsertEntry`. The per-item owner guard stops the run once the
  stored user is no longer that owner. A session whose `userId` isn't the owner
  is an owner change: the run ends with no data call, and re-kicks only when the
  stored owner has moved.
- **The list read is single-flight (#767).** Concurrent `fetchAndCacheRates`
  calls (every `tracker:get-rates` hit, its background `refreshRates`,
  reconcile, the calendars, Prepare for offline) share one `provider.auth()`
  and one `listEntries` per key `generation|userId|status|class`: the session
  generation (`deps.generation`, `lifecycle.generation(trackerId)`, which
  `index.ts` wires for all three trackers), the stored user id (read in the
  same step, so a rig without `generation` still never joins across a switch),
  the `status` filter (`*` for none) and the request class (`interactive` by
  default). The class is in the key for MAL and Shikimori too, on purpose:
  their limiters ignore it, but one key shape for all three is simpler, so a
  reconcile read and an interactive read of the same list stay two reads there
  as well. `get-rates`' cache-hit refresh runs at `background` (#769), so it
  never joins an `interactive` read of the same list either. Only the session,
  the listed entries and the rows `onUnkeyed` reported are shared; the owner
  check, `fromEntries`, `keepQueued`, the cache write and `refreshRates`' hook
  and broadcast stay per caller. Each caller's `onUnkeyed` is called once the
  read resolves, with what the provider reported (`[]` included), and not at
  all when the provider never called it. The entry is dropped in `finally` (the
  `buildOnce` shape), so a settled read, resolved or rejected, is never reused:
  every joiner of a failed read gets its rejection, and the next read starts
  fresh.
- **`changedFields`.** An update passes the fields where what it sends differs
  from the server's entry; a create passes every field the item means to
  change. Shikimori's adapter still sends all four, as in 6.x; AniList's will
  leave an untouched `POINT_100` score alone.
- **The codec writes the cache from `native`.** `fromEntries` builds the rows a
  refresh writes (Shikimori: `buildRateCacheEntries` over the `native` rows and
  their smotret join, so `shikimoriUserRates` keeps `CachedRateEntry` exactly),
  `malIdOf` matches a row for `keepQueued`, and `indexOf` plus `patch` lay a
  value over an existing row. The normalized `TrackerRateEntry` is never
  written.
- **`patchCachedRate(ownerId, malId, values, remoteId?)`** is the one cache
  patch: the drain's settle calls it, and so will #692's `applyChange` at
  enqueue. It returns early when `ownerId` isn't the signed-in user (#588) or no
  row matches; otherwise it runs the cache `store.set`, then `onRateUpdated`,
  then the `rateUpdatedChannel` broadcast. A settled rate passes its `remoteId`;
  an enqueue patch leaves the row's id alone. It invalidates no
  recommendations, and the queue broadcast is the caller's.
- **`patchCachedRateFromRead(ownerId, malId, entry)`** (#752) is the
  server-sourced twin: the same owner guard, no-row no-op and `store.set` →
  `onRateUpdated` → `rateUpdatedChannel` sequence, with the codec's
  `patchFromRead(row, entry)` in place of `patch`. `patchFromRead` writes the
  row's rate fields from the live entry's `native` (the codec's third type
  parameter, `TRate`), the server's update time included, and leaves the
  media block and smotret join alone: Shikimori sets `rate.updated_at` and
  `rate.serverUpdatedAt` from the `/api/v2/user_rates` rate's `updated_at`
  (a rate without one keeps `serverUpdatedAt` and stamps `updated_at`
  locally), AniList writes the native `id`, `status`, raw `score`,
  `progress`, `repeat` and `updatedAt`, and MAL replaces `list_status` with
  `readEntry`'s. Each writes the fields `entry.values` came from, so `read` of
  the result is `entry.values`, AniList's lossy score scales included. Only
  `readRate` calls it; the drain's settle keeps `patch`.
- **The emit order is a contract:** on both the create and the update branch
  the drain patches the cache before it drops the consumed entries, so a
  drained item broadcasts `rateUpdatedChannel` before
  `offlineQueueChangedChannel`. #697's pending overlay relies on it.
- **The hooks** (optional deps):
  - `onRateUpdated(trackerId, malId)`: once per row the patch writes, before
    the rate broadcast;
  - `onRatesRefreshed(trackerId)`: once when `refreshRates` wrote a result,
    after the cache write and before the `ratesRefreshedChannel` broadcast;
    never for a null result;
  - `onNeedsSetupChanged(trackerId)`: on each "Needs setup" transition, after
    the flag changed.

  Shikimori's wrapper wires `onRateUpdated` to `invalidateCalendarCache()` and
  `onRatesRefreshed` to `invalidateCalendarCache()` then
  `invalidateRecommendations()`, 6.x's order and counts. #709 and #706 consume
  the first two for AniList (`anilistCalendarSyncHooks` invalidates AniList's
  calendar on both, then runs #706's tick on a refresh); #702 passes the third.
- **"Needs setup"** is in-memory, read through `needsSetup()`, and not part of
  `getSyncStatus()`, so Shikimori's status keeps its five fields. A `config`
  result sets it, at the item step or the token step. While it is set no drain
  runs: a timer tick or a `drainNow` returns before the token step and sends no
  request. Only `clearNeedsSetup()` clears it (#702 calls it on a client-config
  change and on a successful Test), and a clear kicks one drain. Shikimori
  never produces `config`.
- **Strings are templated by tracker:** `<Tracker> rate limit — will retry`,
  `<Tracker> server error — will retry` and the `[<id> sync]` log prefix, with
  the names from `TRACKER_LABELS` (Shikimori, AniList, MyAnimeList). A refresh
  with no stored user rejects with `Not logged in to <Tracker>`, which every
  provider's `auth()` throws (Shikimori's: see [the adapter](#the-shikimori-adapter)).
- **A refresh reads the user before the token refresh**, because it goes
  through `auth()`. A switch that lands during the refresh now returns null at
  the owner guard, where 6.x fetched the new account's list with the old token.

## The fan-out writer

`src/main/services/trackers/fan-out.ts` (#692, T2b) is the one writer of list
changes. Its factory is `createTrackerFanOut({ store, trackers })`, and every
change goes through `applyChange(malId, change, { target, cause })`, where the
change is a `{ kind: 'set', values, fields?, origin? }` or a mark-watched
`{ kind: 'mark-watched', episode }`. `cause` is `'user' | 'merge' | 'mirror' |
'reconcile'`, named so it can't be read as a queue entry's persisted `origin`.
`index.ts` builds it with one entry per tracker sync instance (Shikimori alone
today) and passes it to the routers as `AppDeps.trackers`.

`applyChange` resolves to an `ApplyOutcome`: `{ kind: 'primary', result }`
when the primary branch ran (`result` null when it wrote nothing), or
`{ kind: 'queued', entry }` when the change was only queued (`entry` null when
nothing differed). Each tracker's `result` is typed through `PrimaryResults`,
and `setPrimaryWriter` takes a writer of that type. A caller that replies to a
request builds the reply from the outcome. The Shikimori handlers reply with
the primary's rate, the synthetic rate `queueRate` builds for a queued copy,
and for an equal copy the requested values under the cached rate id
(update-rate; they match the projection, which a refresh can leave the cached
row behind) or null (mark-watched).

- **The primary** is the stored `trackerPrimary` if that tracker is connected,
  else the first connected tracker in `shikimori`, `anilist`, `mal` order, else
  null. Connected means `<provider>User` is set. This is #696's read rule
  ([Primary, mirrors and feature sources](#primary-mirrors-and-feature-sources)),
  `resolvePrimary` in `trackers/primary.ts`; `index.ts` passes the fan-out
  `trackerLifecycle.primary()` as its `primary` getter.
- **A user change to the primary** runs that tracker's own primary branch,
  unchanged. Shikimori's is `services/trackers/shikimori-primary.ts`: 6.x's
  `sendRate` / `queueRate` and the two handler bodies, moved verbatim, with the
  router's refresh and recommendations invalidation injected
  (`setPrimaryWriter`). It throws or returns null on a refusal, exactly as
  before; otherwise it returns its result, the rate the change was made against
  (the live rate when sent, the cached entry when queued) and the rate it wrote.
  AniList's is `services/trackers/anilist-primary.ts` (#703), queue-first
  ([below](#the-primary-branch)). A primary with no writer throws `<Tracker>
  has no primary write path`.
- **Mirrors fan out only after the primary wrote**, live or queued (parked
  included). On a throw or a null no mirror gets an entry and no mirror clock
  is stamped. The fan-out then reads each other connected tracker's mirror
  toggle (`trackerMirror[id]`, missing means on) in the same synchronous step
  as its append, after every await, and skips a title the provider's optional
  `hasTitle(malId)` says isn't there. That read position is a contract #696's
  mirror-off relies on: a user change still waiting on the primary's request
  when the mirror is switched off appends nothing once it resumes. Reading the
  toggle before the primary's `await` would let it append after the discard.
- **A mirror entry is built from the mirror's own projection**: its cached row
  with each live queued entry for the title laid over it in queue order, each
  entry's `intendedFields` only (a title that is only queued starts from the
  first entry's `before`). For a `set`, `fields` are the fields the user changed
  (where the post-change values differ from the primary's basis) that also
  differ from the projection, and `after` is the projection with those applied.
  A mirror with no row, cached or queued, takes the create rule: `before` is
  `NO_RATE_BEFORE` and `after` / `fields` are all four post-change values. A
  mark-watched runs `nextWatchedRate` on the mirror's projection; null sends
  nothing. Empty `fields` queue nothing. Every mirror entry carries
  `via: 'mirror'` and is queued, never sent live.
- **A user change to a non-primary tracker** (T8b's "Copy from primary") is
  diffed against that tracker's projection, queued only with `via: 'copy'`,
  never fans out, never prompts, and is skipped when nothing differs. A
  non-primary mark-watched has no caller and returns null. The fan-out's
  `projection(trackerId, malId)` exposes the view every builder diffs
  against, for #705's `differs` and its copy. `projectionReader(trackerId)`
  answers the same for many titles from one read of the cache and one of the
  queue, through the same overlay helper (`overlayQueued`); the reconcile
  snapshot uses it (#773).
- **`'mirror'` and `'reconcile'` changes** use the same builder with
  `via: 'mirror'` / `via: 'reconcile'`, restricted to `fields` when given; a
  `'mirror'` change keeps a carried `origin` (#716) and never writes
  `resolvedFields`. Neither fans out again, and the drain never calls
  `applyChange` (the runner's settle listener does, for #716's merge mirrors,
  below). A `'merge'` change is refused: the merge leg and the conflict
  resolution keep writing through `mergeQueues`, with no cache patch.
- **Clocks and the prompt.** A user change stamps each target tracker's clock
  (`rateClockKey`): the primary through its own branch, each mirror and copy
  with its entry's `before` / `after`. `maybeBroadcastCleanupPrompt` stays in
  the primary branch.
- **The enqueue cache patch.** Every entry `applyChange` queues goes through
  the instance's `enqueue(entry)`: the append, then `patchCachedRate` over the
  signed-in user's existing row (the cache `store.set`, `onRateUpdated`, the
  `rateUpdatedChannel` broadcast), then `offlineQueueChangedChannel`, in one
  synchronous step, with no recommendations invalidation and no prompt. No row,
  no patch. A drift-declined item self-corrects on settle through its
  `reconcileCacheFromRate`. The entry's `queuedAt` is the larger of now and
  every `queuedAt` in that queue plus one; the tracker's timer starts and its
  drain is kicked.

| `cause` | Written to | Clock | Prompt | Fans out |
|---|---|---|---|---|
| `'user'`, primary | the primary's own path, then each enabled mirror (`via: 'mirror'`) | each target's | primary only | after the primary wrote |
| `'user'`, not primary | that tracker's queue, `via: 'copy'` | that tracker's | never | never |
| `'mirror'` | that tracker's queue, `via: 'mirror'` | none | never | never |
| `'reconcile'` | that tracker's queue, `via: 'reconcile'` | none (T10's) | never | never |
| `'merge'` | refused: `mergeQueues`, as today | none | never | never |

### Merge results, mirrored on the owner's settle (#716)

A `'merge'` write never reaches the mirrors when it is queued. The runner's
settle listener mirrors it once the owner's tracker has settled it, through
`SyncRunnerDeps.mirrors` (`index.ts` passes the fan-out):

- **The trigger.** A settled item of the owner's tracker with `provenance` and
  no `via`, `applied` / `partial` / `created`. Nothing on `server-won` or
  `dropped`, and a raise path F cancels never queued, so it never settles.
- **The fields.** `fieldsApplied ∩ keys(provenance)`: a user edit consolidated
  into the item was fanned out when it was written. A field whose provenance
  names a library no longer attached (`attached.get` is null, or any of a
  resolution's `libraryIds`) is dropped, under the runner lock, so a Forget
  that won the lock leaves nothing to strip. The values are the settled row's
  (Shikimori's `rate`; another tracker's `after` on the applied fields).
- **The targets.** `mirrorTargets(owner, malId)`: every connected tracker a
  `'user'` change would write (the primary whatever its toggle says, and each
  mirror with its toggle on) that has the title, minus the owner. A target with
  no row for the title, cached or queued (`projection` is null), is skipped and
  logged with the tracker and MAL id; one holding only a queued create gets it.
- **The write.** `applyChange(malId, { kind: 'set', values, fields, origin },
  { target, cause: 'mirror' })`: field-scoped against that tracker's
  projection, `via: 'mirror'`, the provenance carried (Forget strips it), never
  `resolvedFields` (a resolution's mirror takes the scoped drift rule), no clock
  and no prompt. A failure is logged per target and never fails the settle.
- **A `via` settle** (`'mirror'`, `'reconcile'` or `'copy'`) is ignored by the
  settle listener: no pending field, drop counter, conflict or base, and it is
  never mirrored again.
- **Forget** reverts a stripped live `via: 'mirror'` entry's fields in that
  tracker's cache through `revertAndRebase`'s cache step (below), one codec
  patch per row, with no refresh; parked buckets are stripped and rebased only.

### Consolidation and the drop match

- `consolidateQueue` builds one item per MAL id **and `via` value**, placed at
  its first entry: a `via` entry never consolidates with a non-`via` one, and
  `'mirror'`, `'reconcile'` and `'copy'` stay apart. Entries with the same `via`
  consolidate as before.
- On a via-free item, a later entry that changes a field's value without
  provenance for it clears that field's provenance (and `origin` once none is
  left). A user edit that writes the merge's own value keeps it.
- The settled event carries the item's `via`. The drain drops and stamps 5xx
  clocks on `(malId, queuedAt, via)` (`dropFromParked`, `recordServerError`,
  `recordServerErrorInParked` take the `via`), so two items that share a
  `queuedAt` across `via` values never consume each other's entries.
- A `via` item with nothing to change makes no `upsertEntry` call; every other
  item keeps the PATCH on a drift match.

### `discardQueue(trackerId)`

Called by `tracker:set-mirror` (#696) after the user confirms switching a
mirror off. Under that tracker's `withQueueLock`, in one synchronous step, it
removes every live `via: 'mirror'` entry (owner-leg entries, copies, reconcile
winners and parked buckets stay), rebases the later `via` survivors, reverts
the dropped fields in the cache locally (no refresh), broadcasts the queue and
returns the count. `mirrorQueueCount(trackerId)` counts those entries for the
setter's "N changes won't be sent".

The revert and the rebase are one pure helper, `revertAndRebase(slots, opts)`
in `lib/shikimori-queue.ts`, shared with Forget (its cache step for stripped
live `via: 'mirror'` entries, #716).
A slot is one queue entry through a strip: as queued, what is left of it, and
the fields taken. Per title with a cached row, for each stripped field `f`,
with `L` the last stripped entry that has `f`:

1. a survivor queued after `L` that has `f` leaves the field alone;
2. so does a cache that no longer shows `L.after[f]` (a refresh, a settle or a
   later write rewrote it);
3. otherwise the target is the `after[f]` of the last survivor queued before
   `L` that has `f`, else the earliest stripped entry's `before[f]`.

A survivor's fields are its `intendedFields`, so an unscoped survivor counts as
all four. Only fields that differ are written, with one codec patch per row
carrying the current row with only those fields replaced. The rebase sets, for
each stripped `f`, every surviving `via` entry queued after the earliest
stripped entry for `f` to `before[f]` = the `after[f]` of the nearest survivor
before it that has `f` (else that earliest stripped `before[f]`), and also
`after[f]` when it doesn't carry `f`. Non-`via` survivors are never rebased.

## The reconcile review

#708 (T10) adds the connect-time review: the tracker under review (the one
just connected, or the mirror switched back on; "other" in the code) against
the current primary. The diff engine is pure,
`src/main/lib/tracker-reconcile-diff.ts`; the service is
`src/main/services/trackers/reconcile.ts`; the sheet is
`components/trackers/ReconcileSheet.vue`.

- **The read phase.** `tracker:reconcile-start` re-reads the reviewed list into
  its cache (`refreshRates` with `keepQueued`) at the AniList limiter's
  `reconcile` class. When one side is AniList, the other side's titles that the
  list read didn't seed are looked up in the id map (`idMal_in`, chunks of 50,
  also at `reconcile`); the list read and each chunk count toward the read
  progress. Only a successful lookup that omits a title makes it "can't be
  matched". A failed lookup (any class) leaves its titles "pending lookup" with
  the error; the next start looks them up again.
- **The diff** runs on the two projections (`TrackerFanOut.projection`: each
  cache with its live queue laid over it, the last live read included, #752),
  so a winner already queued no longer differs. The categories are differs
  (with the differing fields), only on the primary, only on the other, can't
  be matched (a title the AniList side can't hold, or an AniList entry whose
  media has no `idMal`: the list read reports those through `onUnkeyed`), and
  pending lookup. "Is this a difference?" is #705's `rateDiff`
  (`trackers/rate-diff.ts`): score rounding under the AniList user's
  `scoreFormat` and a score at that scale's step are no difference, in both
  directions. Rewatch counts are compared as-is: the adapters already deliver
  them in the app's count-at-start semantics, so the diff applies no shift.
  A snapshot (`start`, `get`, `apply`, and the re-read's `landed`) reads each
  side once (#773): a read scope built per call holds each side's
  `TrackerFanOut.projectionReader` (one store read of its cache and one of its
  live queue, indexed by MAL id, the first cached row per title as
  `cachedRate` takes it, the same overlay as `projection`), the MAL ids both
  sides project, and the rows the titles and posters come from (the primary's
  first row for a title, else the reviewed tracker's). The scope never
  outlives its synchronous call. Each store read clones the whole value, so
  the per-title reads this replaces made a snapshot quadratic in the list
  size. The enqueue-time recompute still reads one title fresh per decision.
- **Writing winners.** Each goes through `applyChange(malId, change, { target,
  cause: 'reconcile' })`: "primary wins" and "add to ‹other›" target the
  reviewed tracker, "‹other› wins" and "add to ‹primary›" the primary. The
  entry is field-scoped (`fields` = the decided fields, every field for an
  add) and carries `via: 'reconcile'`, never `origin`. So it takes the drain's
  field-scoped drift policy, never fans out again, stays its own work item,
  survives `discardQueue`, stamps no rate clock and raises no cleanup prompt.
- **The enqueue-time recompute.** Main holds the decisions and queues them in
  pages of 25 per target; a target's next page is queued only once the
  previous one settled. When a page is queued, both projections are read
  again: a decided field whose winner value no longer equals the value
  decided on, or whose loser value no longer equals the one shown (a
  `differs` decision carries `loser`), is dropped and its row returns to
  undecided (shown again with the fresh values), so a newer edit on either
  side, a mirror-off edit on the primary included, is never rolled back; a
  decided field whose pair no longer differs is dropped, and the decision's
  other fields are still written. An add (and a remove) is all or nothing:
  if the target now has an entry, or the winner's entry changed, the row
  returns to undecided.
- **Priority.** The drain sends a `via: 'reconcile'` item's `getEntry` and
  `upsertEntry` with `{ priority: 'reconcile' }` (`TrackerCallOptions`); AniList
  maps it to its limiter class, so a live user request goes first, and a user
  edit queued behind a page waits for that page only. Shikimori and MAL have
  no classes and ignore it (MAL keeps its conservative spacing).
- **Progress and the ETA.** `tracker:reconcile-progress` reports the read phase
  and each target's apply phase ("N of M sent"). Only a target whose limiter
  exposes a rate gets an ETA: AniList's remaining items × 2 requests ÷ its
  current limit. Shikimori and MAL targets report `etaMs: null`. A winner
  AniList rewrites gets a corrective write (#765), so a finished rewatch
  costs 3 requests and the ETA undercounts it. The renderer asks for a
  snapshot on an `apply` event only while that tracker's sheet is open, with
  one `tracker:reconcile-get` in flight at a time and the next started no
  sooner than `RECONCILE_REFRESH_MIN_MS` (1 s) after the last, so the events
  in between get one trailing get (#773). A `read` event asks for none: it
  moves the read bar and puts a loaded review back to reading, and `start`
  answers with the rows once the read ends. A page queues its decisions with
  a macrotask between each, since each one persists the queue; after each
  gap the review is checked again (`current`, then `stillValid`), so a logout
  in the gap ends it before another entry is queued. Until each is queued, a
  page's decisions stay in `inPage`, and a snapshot taken in a gap shows
  their rows as decided.
- **When a target is done (#774).** Every `apply` event also carries the
  target's `failed` and `queued` (its winners in the live queue, not settled
  yet). A target is settled once no page is running and nothing it queued is
  unsettled; a page in flight, `inPage` decisions included, is not settled.
  Each run ends with one event marked `final: true`, sent when it settles:
  from `kick`'s `.finally` when nothing re-kicks it, which is after the
  drop's re-read and `landed()` and after the adds' re-read, or from the
  settle of the last entry a rejected run left queued. The counts don't
  change after it until a new Apply. An offline target sends none: it is
  still waiting on its page. Each `TrackerReconcileTarget` in a state carries
  the same `settled`, so a reopened review tells the renderer which targets
  are done. No `apply` event is sent for a review main no longer holds, or
  one a primary change or an account change has ended.
- **Failure isolation.** A target's paused drain (rate limit, session expired,
  "Needs setup", offline) pauses only that target's pages; the review state
  names the reason per target, and the other target's winners still drain.
  A reconcile item the drain drops (an `item`-class error, or 24 h of 5xx)
  counts as not sent (the target's `failed`, "N of M sent · K not sent"),
  never as sent; its row returns with the error, and the target's list is
  re-read once that page settles so the diff shows what the server kept. If
  that re-read fails, the row is still shown, rebuilt from what the sheet
  showed, and the next page or start re-reads the list again. A re-read that
  finds the pair equal (the server holds the winner's value after all) ends
  the row, and it counts as sent. A new decision for the row retries it.
  A winner the server rewrote after the write (#765, the drain's
  `adjustedByServer`) counts as not sent the same way and returns with the
  drain's error, whatever its outcome; the cache already holds the returned
  entry, so no list re-read is needed for its row.
- **Remove** is a direct `deleteEntry` on the reviewed tracker, at the
  `reconcile` class, made only while online and never on Shikimori or into a
  queue. A 404 is success (both providers say so), and success drops the
  cached row (`removeCachedRate`), so a re-run doesn't list it again. A failed
  remove counts as not sent and stays on its row with the error, to retry.
- **Remove asks the primary first (#866).** The primary's list read can miss a
  title it holds (Shikimori's list read once sent `censored`; a cache older
  than an edit made on the site), so before the delete the primary's live
  `fetchEntry(malId, { priority: 'reconcile' })` is read. MyAnimeList's title
  404 counts as not on the list. A rate there deletes nothing: the row errors
  ("It's on your ‹primary› list. The list read missed it, so nothing was
  deleted"), and the primary's list is re-read once that page settles, one
  read however many removes it stopped (a failed re-read is retried by the
  next page or start). A stopped title that re-read brings back leaves the
  counts and loses its error, its row now the diff's (gone when the pair is
  equal, Differs otherwise). A check that fails deletes nothing either
  ("Couldn't check ‹primary›: ‹error›", retryable). Only `null` goes on, and
  only after the review is checked again: an ended review, a primary or
  account change, or a decision the fresh projections no longer recompute to
  `remove` deletes nothing, and the delete takes the cached entry id read
  after the check.
- **Adds.** The drain's create has no cached row to patch, so the target's
  list is re-read after its last page; until then a settled add stays out.
- **Resumable, with nothing stored.** The review lives in main for the session,
  per reviewed tracker; a primary change, or a logout or switch on either
  side, ends it. Across a restart the queues carry what was applied, and a
  re-run recomputes the rest. Skips are never sent, so skipped rows come back
  on every re-run; the sheet says so. A quit while winners are sending keeps
  only what was queued: the queued page drains after the restart, and the
  held decisions not queued yet come back undecided on the next review
  (#774). The sheet's keep-open line says so.
- **When it is offered.** On a sign-in's successful auth result with 2 or more
  trackers connected once that account is in (the store reads the accounts
  afresh for the count, and a reconnect of the same account opens nothing),
  never on `tracker:accounts-changed` alone; on the mirror-on offer (the store
  sets `openReconcile`); and from "Review differences" on each non-primary
  card. A single-tracker user sees none of it.
- **The second-tracker flag** is on in every build since 7.0.0, so a packaged
  build offers all of the above (§ The second-tracker flag).

## The IPC surface

#694 (T3a) adds the tracker-generic rate, sync-status and queue channels
(`tracker:*`, each naming its `trackerId`); [IPC](./ipc.md) lists them. Their
handlers live in `src/main/ipc/trackers.ipc.ts`, and the work behind each one
is a shared function in `src/main/services/trackers/rates.ts`
(`createTrackerRates({ store, trackers, isOffline })`, `AppDeps.trackerRates`).

- **An instance's lifetime isn't tied to sign-in.** An instance exists for
  every tracker whose provider has landed, whatever its user and credentials
  hold. A signed-out or expired tracker answers through its instance's own
  checks: an expired session still queues `update-rate` and
  `mark-episode-watched`, serves `get-rate` from the cache and reports
  `sessionExpired: true`. "No instance" means only a provider that hasn't
  landed; every tracker has one since #703 (AniList) and #702 (MAL).
- **With no instance**, `get-rate` answers `null`, `get-rates` an empty
  snapshot, `trigger-sync` does nothing, and `update-rate` throws
  `Not logged in to <Tracker>`. `get-sync-status` returns a default idle status
  whose `queueLength` and `sessionExpired` come from the tracker's store keys,
  and `get-offline-queue-length` reads the same queue key, so the two agree.
- **`get-rates`' cache-hit refresh has a cooldown (#769).** A cache hit answers
  from the cache and starts a background refresh only when no list read of that
  tracker and session from `rates.ts` is in flight and the last one settled at
  least `BACKGROUND_REFRESH_COOLDOWN_MS` (60 s, AniList's budget window) ago. A
  skipped refresh is dropped, not deferred: the next cache hit after the window
  refreshes. The reads that count are `rates.ts`' own unfiltered ones: the cold
  fetch (a filtered read doesn't write the cache), `refreshInBackground` and the
  gated cache-hit refresh. Each is counted in flight under the session key read
  at its start, `generation|userId` (`deps.generation`, which `index.ts` wires to
  `lifecycle.generation(id)`, and the stored user id), and stamped when it
  settles, resolved, null or rejected: the window runs from the settle, and a
  failing refresh isn't retried at the poll rate either. The state is a map keyed
  by tracker and session, so an old session's read settles into its own window
  and never touches the new one's: a re-login or a switch starts a fresh window.
  While offline nothing is counted or stamped, since no refresh starts. The
  event-driven kicks (`refreshInBackground`: the presence kick, the login or
  switch kick, Shikimori's new-rate write) are never gated, but they count, so a
  cache hit right after one skips. The cache-hit refresh runs at `background`,
  below the user's writes on AniList's limiter; the kicks and the cold fetch stay
  `interactive`. In-app writes patch the cache themselves, so the window only
  delays changes made outside the app. Other list readers (reconcile, the
  calendars, Prepare for offline, MAL primary) neither stamp nor are gated.
- **Parked queues never go through an instance.** `get-parked-queues` and
  `discard-parked-queue` read and edit the tracker's parked-queue key, signed in
  or not: logout is what fills it. The generic summary keeps the bucket key as a
  string `ownerId` (`null` for the unknown-account bucket).
- **Writes.** `update-rate` calls `applyChange` with `cause: 'user'` on the
  primary, and the fan-out reaches the mirrors. With `only` it writes that one
  tracker with no fan-out (`applyChange`'s `mirrors: false`; a non-primary
  tracker takes the § 3a copy). It replies with the values written or queued.
  `mark-episode-watched` goes to the primary and resolves `null`, calling no
  provider, when no tracker is connected.
- **`get-rate`'s per-title fields.** The result is `{ values, stale, mediaId?,
  queued, unmapped, differs }`, with `values` null when a connected tracker has
  no row for the title. `mediaId` is the tracker's own media id where it isn't
  the MAL id (T7 fills it for AniList). T8b (#705) adds the other three,
  computed in main from its own state (`titleSignals` in `rates.ts`):
  `queued` when that tracker's live queue holds an entry for the title,
  `unmapped` when the provider's `hasTitle` is false (AniList's fresh negative
  id-map entry; a cold map is mappable), and `differs`, which applies [the
  difference rule](#the-difference-rule) to that tracker's projection and the
  primary's (`[]` for the primary, for an unmapped title and when the primary
  has no row, cached or queued). A queued-only change emits
  `tracker:offline-queue-changed` and no `tracker:rate-updated`, so the
  renderer refetches the result on both events.
- **A live read lands in the cache** (#752), before the signals are computed,
  so the panel (the live read), the chips' `differs` and the copy (the
  projection) read one snapshot. `readRate` takes `cachedRate(malId)` before
  the `fetchEntry` await. After it, it calls `patchCachedRateFromRead` with
  the account the read started for, and only when the read is live, the entry
  and a cached row both exist, the row still equals that snapshot (same
  `remoteId` and four values), the live queue (read after the await) has no
  entry for the title, and the values differ. So a stale or failed read, a
  queued title, a title with no row, a row another write moved while the read
  was in flight, and an equal read never patch; the last is what ends the
  `rate-updated` → held refetch → `get-rate` chain. A stand-down heals for a
  held title: every write that can move the row broadcasts `rate-updated`
  (`patchCachedRate`, the read-patch) or `rates-refreshed` (`refreshRates`),
  and the store refetches the held title on either, so the next read starts
  from the new row. The one unbroadcast cache write, `getRates`'
  `fetchAndCacheRates`, runs only into an empty cache, where there is no row
  to protect. A presence mismatch against the post-await cache kicks
  `refreshInBackground` once per `${tracker}:${user}:${malId}` per session: a
  live entry with no row (a site-side add, or an in-app first add whose
  enqueue and settle had no row to patch), or a null entry over a row (a
  site-side removal). The key is never cleared, and an account switch during
  the read kicks nothing. The patch queues nothing, stamps no rate clock and
  mirrors nothing. It runs for every user, single-tracker ones included,
  through `tracker:get-rate`. The write-back is best-effort: a throw in it is
  logged, and `get-rate` still answers with the live read.
- **"Copy from primary"** (#705, `tracker:copy-from-primary`,
  `copyFromPrimary` in `rates.ts`) reads the primary's projection, gates on
  the same `differs`, and only when it is non-empty calls `applyChange(malId,
  { kind: 'set', values }, { target, cause: 'user' })`, which takes the
  non-primary branch above (`via: 'copy'`, field-scoped, queued, no fan-out,
  no prompt). It refuses the primary, a tracker that isn't connected, a title
  `hasTitle` rejects and a primary with no row, and resolves the target's
  projection. The renderer never assembles the values, so a copy can't send
  what it saw before a queued edit landed. On drift the copy is field-scoped
  like any mirror entry: a mirror the user changed on its own site keeps that
  value, the settle pulls it into the cache, and the chip shows the
  difference again. That is intended; never switch the copy to
  `resolvedFields`.
- **Shikimori signed out** answers on the `tracker:*` channels as 6.x's
  aliases did: `tracker:get-rate('shikimori', …)` rejects with the
  not-connected error, `tracker:mark-episode-watched` resolves `null`, and the
  parked queues are read from the store key. The `shikimori:*` aliases of
  these channels were removed in #717 (T14); [IPC](./ipc.md) lists what stays.

**The Shikimori bridge.** `src/main/trackers/events.ts`
(`createShikimoriEventBridge`) wraps the `broadcast` that `index.ts` hands to
every Shikimori emitter: the sync service, the sync-runner, the runner's
wholesale refresh (`services/sync-runner/rate-refresh.ts`) and
`AppDeps.broadcast`. Those emitters send Shikimori's raw payloads on the four
`tracker:*` rate, queue and status channels, and the bridge shapes each with
`trackerId: 'shikimori'`, as AniList's bridge does; every other channel passes
through, `shikimori:anime-details-updated` included. Until #717 it sent a
`shikimori:*` twin with 6.x's payload first; that double-emit is gone. A
shaped payload:

- `tracker:rate-updated` and `tracker:rates-refreshed` carry the normalized
  read-side entries (the codec's `entryOf`, `smotretAnime` included; never
  written to the cache) and `raw`, the persisted `CachedRateEntry` row or
  rows, the same objects the emitter sent. `raw` is Shikimori's alone, for
  `useShikimoriStore().rates`.
- `tracker:offline-queue-changed` carries `{ trackerId, length, queuedAfter }`.
  `queuedAfter` is read from the live queue at emit time, never from the
  caller, so no emitter can send a stale overlay.
- `tracker:sync-status` carries the status with `needsSetup` from a getter on
  the Shikimori instance, which the emitter's status doesn't carry.

The `tracker:*` event channels are config on the bridge in `index.ts`, and
`trackers.ipc.ts` names none of them, so the emitter scan in
`test/ipc-channels.test.ts` finds them only there. The AniList instance (#703)
emits `tracker:*` only, through its own bridge (`createAniListEventBridge`,
`trackers/anilist/events.ts`), which shapes the generic service's raw
payloads into the same four `tracker:*` payloads, with no `raw`; the MAL
instance (T6) does too.

## Accounts and sign-in

#695 (T3b) adds the account channels (`tracker:list-accounts`,
`tracker:begin-auth`, `tracker:complete-auth`, `tracker:cancel-auth`,
`tracker:logout`, `tracker:get-client-config`, `tracker:set-client-config`;
[IPC](./ipc.md) has the payloads). Two modules sit behind them:
`src/main/trackers/lifecycle.ts` (`AppDeps.trackerLifecycle`), and the sign-in
attempts in `src/main/trackers/auth-session.ts` (`AppDeps.trackerAuth`).
`index.ts` builds both, and each calls the other only at call time.

**`authFlow` beside `auth`.** A provider's sign-in is its optional `authFlow`
member (`TrackerAuthFlow` in `trackers/types.ts`): what a paste is (`'url'`,
`'token'` or `'code'`), `needsSetup()` (MAL with no client ID), `begin()` (the
authorize URL and, for a `'url'` flow, the `state` and verifier), `loopback()`
(MAL's port and callback path) and `exchange(input, attempt)`, which runs the
code or token exchange and the user read and writes nothing. `auth` stays the
session getter every drain tick calls. Shikimori's `authFlow`
(`shikimoriAuthFlow` in `shikimori.provider.ts`) wraps `getAuthUrl`, then
`exchangeCode` and `getUser`, in `SHIKIMORI_EXCHANGE_CODE`'s order.

**The attempt state machine.** `idle → binding → waiting → exchanging →
connected | cancelled | error`, one attempt per tracker, in memory only: a
restart or a lost window loses it, and the user presses Connect again. No
pending-verifier key exists.

- `BEGIN` refuses while offline (`offline`, with no bind and no browser) and
  with nothing to set up from (`needs-setup`). A second `BEGIN` cancels the
  first, which resolves `cancelled`; that is also how a reloaded window's old
  `BEGIN` is released.
- **Bind, then open.** A loopback flow binds `127.0.0.1` and then `::1` on the
  same port before `shell.openExternal`: with PKCE `plain` the verifier is in
  the authorize URL, so whoever holds the port receives the code.
  `EADDRNOTAVAIL` or `EAFNOSUPPORT` on `::1` means the host has no IPv6
  loopback, and the flow continues on `127.0.0.1`. Any other bind failure
  (`EADDRINUSE` on either address included) is `port-busy`: the browser is
  never opened automatically, the `127.0.0.1` listener is closed, and the
  attempt stays held with `authorizeUrl` for T6's "Open anyway", Copy link and
  paste field. A failed `openExternal` is `open-failed`, also with the URL and
  the attempt held.
- **Completing.** The loopback callback and a `'url'` paste must carry the
  held `state` and a `code`; otherwise the callback gets a static refusal page,
  the paste an `error` / `auth` result, and the attempt keeps waiting. A
  callback or paste that arrives while the attempt is `exchanging` runs no
  second exchange: it resolves that one exchange's result, and the loopback
  answers with the static page.
- **After it connected.** Only a replay, the same code or token again while
  its credential is still stored, gets the connected result back with no
  exchange (a double submit, or a late paste of the URL the loopback took).
  Anything else drops the attempt and is a new sign-in: a different token is
  an account switch, and any paste after an expiry cleared the credential runs
  a fresh exchange. For MAL that means a URL from another attempt is refused
  as expired, like a paste with no attempt held.
- **No attempt held.** A `'token'` or `'code'` completion (AniList, Shikimori)
  registers an implicit attempt that starts in `exchanging`, so cancel, logout
  and a new `BEGIN` stop it like any other. A `'url'` completion (MAL) returns
  `error` / `auth` and writes nothing: the verifier went with the attempt.
- **Results.** An error from the exchange or the user read takes its `kind`
  from the provider's `classifyError` (`config` is the card's "Needs setup").
  `CANCEL` closes the loopback, drops the attempt and resolves the pending
  `BEGIN` `cancelled`.

**The account lifecycle.** `completeLogin(trackerId, load, { attempt })` and
`logout(trackerId, opts)` generalize 6.x's `SHIKIMORI_EXCHANGE_CODE` /
`SHIKIMORI_LOGOUT` with #588's rules, keyed by `TRACKER_KEYS[trackerId]`:

- **Login.** Nothing is written until `load` (the exchange and the user read)
  resolves and, for AniList and MAL, until `vault.encrypt(credentials)`
  resolves. Then one synchronous block runs, with no `await` in it: the head
  checks; the park and reset on a switch; the credential (`vault.commit` for
  AniList and MAL, a plain `store.set` for Shikimori), the user,
  `<provider>SessionExpired = false` and the generation bump; then the restore.
  The login never calls `vault.write`, whose store would land a step before
  the user.
- **The head of the block.** The stale-attempt check: the attempt's identity
  and `generation(trackerId)`, both captured before `completeLogin`'s first
  `await`, must be unchanged, or the login writes nothing, bumps nothing and
  resolves `cancelled`. That stops a sign-in the user cancelled, logged out of
  or restarted while it was exchanging, reading the user or encrypting. #701
  (T5b)'s second-tracker check goes beside it, and #696's second-connect
  primary write goes with the commit after both, so a refused login writes no
  primary. `SHIKIMORI_EXCHANGE_CODE` passes no attempt and stays unguarded,
  as in 6.x.
- **A switch.** A different user is an account switch for every tracker: the
  live queue is parked under the previous owner (`parkEntries`), or under
  `UNKNOWN_OWNER` when there was no user, and the tracker's user-scoped state
  is reset. A same-user reconnect parks nothing and keeps the caches.
- **The restore.** `takeParked` for the new user, merged into the live queue
  (`mergeQueues`), the queue broadcast, a background rate refresh after a
  switch or a restore, then the timer, a drain and the status broadcast.
  Shikimori's router sets its own steps (`setSteps('shikimori', …)`: 6.x's
  `sync.*` calls, the prefetch abort and snapshots in the reset, and the Shared
  Library login run). Any other tracker uses its sync instance, looked up
  through `services/trackers` at call time; with no instance every step is
  skipped, never thrown. Steps that set no `afterLogin`, registered or not,
  get the lifecycle's `afterLogin` dep, which `index.ts` sets to the same
  Shared Library login run (#714), so an AniList or MAL login drops a claim
  and merges that account's libraries too, also once their routers register
  steps; a registered `afterLogin` (Shikimori's) wins.
- **Logout** cancels any attempt held for the tracker, parks the live queue
  under the user (`pending: 'keep'`, the default) or drops it (`'discard'`),
  clears the credentials (`vault.commit(key, null)` for AniList and MAL: no
  decrypt), the user, the live queue and the user-scoped state, sets
  `<provider>SessionExpired` to false, bumps the generation, stops the timer
  and broadcasts the queue and the status. A tracker never connected
  (credentials and user both null) is a no-op: no vault, no bump, but its held
  attempt is still cancelled (6.x's `shikimori:logout` cleared even then; it
  went in #717 with no renderer caller). Logging out the primary also
  reassigns `trackerPrimary` in the same synchronous block that clears the
  user (#696, below), and `tracker:logout` resolves `{ needsPrimaryChoice? }`.
- **The session generation** is per tracker and in memory: bumped by every
  committed login and every logout that had something to clear, never by a
  refused or failed login, and never by another tracker's. #702 (T6)'s refresh
  captures `generation(trackerId)` when it starts and stores its tokens only if
  it is unchanged.
- **User-scoped state** (`USER_SCOPED_STATE`): Shikimori's `shikimoriUserRates`,
  `shikimoriAnimeDetails`, `shikimoriProfile`, `shikimoriFriends`,
  `shikimoriRecommendations`; AniList's `anilistUserRates`,
  `anilistAnimeDetails`, `anilistFriends` (#712), `anilistRecommendations`
  (#711); MAL's `myanimelistUserRates`, `myanimelistAnimeDetails`,
  `myanimelistRecommendations` (#711).
- **What survives a logout:** `anilistIdMap`, the rate clocks in
  `syncMeta.rates`, the parked queues, and MAL's client config and secret
  (they describe the user's MAL app registration, not the session).

**The accounts state.** One builder, `accountsState()`, answers
`tracker:list-accounts` and builds `tracker:accounts-changed` (#696). It reads
the store only: `hasCredentials` is whether the credential key is non-null,
`credentialState` is `'locked'` only when the vault's `isLocked(key)` says the
last read failed on the blob still stored (asked only when one is stored), and
`needsSetup` is MAL's missing client ID or the instance's `needsSetup()`. On a
Shikimori-only profile, listing, a Shikimori login and a logout never call the
vault.

**The MAL client config.** `tracker:get-client-config` and
`tracker:set-client-config` are the only reader and writer of
`myanimelistClientConfig` and `myanimelistClientSecret` for the renderer
(`setClientConfig`, [Storage](./storage.md)). The secret is never returned.

### The second-tracker flag

#701 (T5b) gates connecting a second tracker behind this flag. #708 (T10)
shipped the review it waited for, and 7.0.0 turned it on in every build once
#698 (T4b), #699 (T4c), #704 (T8a), #705 (T8b), #706 (T11a), #714 (T13b) and
#716 (T13d) had landed. `secondTrackerEnabled(isPackaged)`
(`src/main/trackers/flags.ts`) is true packaged and unpackaged; the seam stays,
so turning it back off for packaged builds is `return !isPackaged`. `index.ts`
computes it once and passes the one value through `AppDeps.secondTrackerEnabled`
and the lifecycle's deps, so a test flips it by building deps. It is separate
from the AniList and MyAnimeList cards' flag (`newTrackerCardsEnabled`, #703),
which turned on in the same release. The rules below are what the flag does
while it is off.

- **The rule.** While the flag is off, a sign-in for tracker X is refused when
  another tracker Y ≠ X has a user (an expired session counts). A reconnect of
  the same tracker isn't a second tracker, so Shikimori's "Sign in again"
  keeps working. One function, `assertMayConnect`, applies it everywhere; the
  reason is "Connecting a second tracker isn't available yet".
- **At begin.** `tracker:begin-auth` and `shikimori:get-auth-url` reject before
  any attempt starts: no browser opens and no port is bound.
- **At commit.** An attempt stays open after its `BEGIN` resolves, so a later
  paste or loopback callback could otherwise commit a second tracker (begin
  AniList; connect Shikimori; paste the AniList token). `completeLogin` checks
  again at the head of its synchronous block, after the user read and, for
  AniList and MAL, after `vault.encrypt` resolves, so a Shikimori commit that
  landed during the encrypt is seen. The check runs after the stale-attempt
  check and before the park, the credential commit and #696's second-connect
  primary write, so a refused login writes nothing: no credentials, no user,
  no `<provider>SessionExpired`, no park, no `trackerPrimary`. It rejects with
  `SecondTrackerRefusedError`; the attempt ends in `error` with `kind: 'auth'`,
  and `shikimori:exchange-code` rejects with the same message.
- **The renderer.** The accounts state carries the flag as
  `secondTrackerEnabled`. A card for a tracker that isn't connected hides its
  Connect action, and says why, while another tracker is connected and the
  flag is off (the Shikimori card too, for an AniList-only user).

## Primary, mirrors and feature sources

#696 (T3c) adds the three setters (`tracker:set-primary`, `tracker:set-mirror`,
`tracker:set-feature-source`), the primary's reassignment on a disconnect and
on a second connect, and `tracker:accounts-changed`; [IPC](./ipc.md) has the
payloads. The setters live in `src/main/services/trackers/choices.ts`
(`AppDeps.trackerChoices`); the reassignments and the broadcast live in
`trackers/lifecycle.ts`. `set-setting` refuses `trackerPrimary`,
`trackerMirror` and `trackerFeatureSource`, naming these channels, so a setter
is the only writer and its side effects always run.

**How the stored primary is read.** The stored `trackerPrimary` if that tracker
is connected (`<provider>User` set); otherwise the first connected tracker in
`TrackerId` order (`shikimori`, `anilist`, `mal`, the order #706's resolver
uses); `null` when none is connected. With one connected tracker this is #690's
"the only connected tracker" rule. It lives in one function, `resolvePrimary`
(`src/main/trackers/primary.ts`): `trackerLifecycle.primary()` and the
accounts state's `primary` answer with it, and `index.ts` hands the fan-out
`() => trackerLifecycle.primary()`, read at call time, so the writes and the
accounts state can't disagree. Connected never depends on a sync instance.

**The invariant: 2 or more connected means `trackerPrimary` is non-null.** The
two reassignments below maintain it, so with 2 or more trackers connected the
fallback order never picks the primary. A Shikimori-only profile never has 2
connected, so its login, switch and logout leave all three keys at their
defaults and its `config.json` doesn't change.

- **A disconnect of the primary** (the resolved one) writes the new
  `trackerPrimary` in the same synchronous block that clears its
  `<provider>User`, with no `await` between them, so a fan-out or a resolver
  tick never sees it naming a disconnected tracker. With 2 or more left it
  writes the first of them in `TrackerId` order at once and `tracker:logout`
  resolves `{ needsPrimaryChoice: { candidates } }` (every remaining connected
  tracker, in that order); #701 (T5b) asks which becomes primary, defaulting to
  that one, and dismissing the dialog keeps it. With exactly one left that one
  is written. With none left `trackerPrimary` goes back to `null`, written only
  if it isn't already. A disconnect of any other tracker leaves it alone.
- **A second connect keeps the existing primary.** When a login connects a
  tracker that had no user while another is connected and `trackerPrimary` is
  still `null`, the already-connected primary (the first connected in
  `TrackerId` order) is written, so an AniList-only user who connects
  Shikimori keeps AniList. The write sits with the credential commit, after the
  head checks (the stale-attempt check, and #701's second-tracker check beside
  it), so a refused or overtaken login writes no primary.

**`setPrimary(trackerId)`** rejects a tracker that isn't connected and accepts
one whose session expired or that needs setup: connected means the user is
set, and writes to it queue until it can drain. It writes `trackerPrimary` and
broadcasts. The current (resolved) primary again is a no-op: no write, no
broadcast. No queue moves: each tracker keeps its own, and every reader takes
the primary at call or tick time. The old primary becomes a mirror under its
stored toggle.

**`setMirror(trackerId, enabled, { confirm })`** rejects a tracker that isn't
connected, and the current primary in both directions, leaving its stored
toggle for when it stops being primary. A missing toggle reads as on. A call
that matches the stored toggle is a no-op (`{ applied: false }`: no write, no
broadcast and no `offerReconcile`).

- **Off without `confirm`** writes nothing and returns `pendingMirrorChanges`,
  that tracker's live `via: 'mirror'` count (`mirrorQueueCount`).
- **Off with `confirm`** writes `trackerMirror[id] = false` first, broadcasts,
  then runs `discardQueue(trackerId)`, which takes the tracker's
  `withQueueLock` itself, and returns `discarded`, the count it removed. The
  flag is written before the lock is even awaited, so a drain in flight
  finishes its item (sent, not discarded) and no new mirror entry can be
  appended once the flag is down: the fan-out reads the toggle in the step
  that appends, after the primary's `await`. `discarded` can be smaller or
  larger than the `pendingMirrorChanges` shown earlier: the drain can send some
  while the dialog is open, and the user's changes keep adding them until the
  confirm. #701 reports `discarded`. A discard that rejects is logged and
  returns `{ applied: true, discarded: 0 }`: the toggle is already off and
  broadcast, so an error would read as a revert that never happened, and the
  entries it didn't remove stay queued.
- **On** writes `trackerMirror[id] = true`, broadcasts and returns
  `offerReconcile: true` for #708 (T10)'s reconcile review.

**`setFeatureSource(feature, trackerId | null)`** takes a feature in
`calendar`, `chronology`, `forYou`, `details`, `airing` and a connected,
capable tracker, or `null` to clear the override. Capable reads the tracker
provider's `TrackerCapabilities`: `calendar` → `getCalendar`, `chronology` →
`getRelated`, `forYou` → `getRecommendations`, `details` → `getDetails`,
`airing` → `getAiringInfo`. Since #706 the check reads the static matrix in
`src/shared/trackers/feature-source.ts` (`isCapable`), the one the renderer's
dropdowns read, not each provider's `TrackerCapabilities`. It writes
`trackerFeatureSource` and broadcasts; the stored value again is a no-op. An
override naming a tracker that later disconnects is kept, and the resolver
skips it, so a reconnect restores it.

### Feature sources

#706 (T11a) resolves each feature's tracker. `src/shared/trackers/feature-source.ts`
holds one pure resolver and one static capability matrix, shared by main and
the renderer so the two can't disagree:

- **`resolveFeatureSource(feature, { connected, primary, overrides, capabilities? })`**,
  for a `FeatureKey` in `calendar | chronology | forYou | details | airing`
  (the ambient `TrackerFeature`), picks the override if it is connected and
  capable, else the primary if it is, else the first connected capable tracker
  in `TRACKER_ORDER` (`shikimori`, `anilist`, `mal`), else null. `capabilities`
  defaults to `CAPABILITY_MATRIX`; only `test/shared/feature-source.test.ts`
  passes another.
- **"Connected" means an account is present** (`<provider>User` set), never
  "credentials are present", so an expired session keeps its source rather
  than handing the feature to another tracker.
- **`CAPABILITY_MATRIX`**, keyed by capability:

  | Feature | Capability | Shikimori | AniList | MyAnimeList |
  |---|---|---|---|---|
  | `calendar` | `getCalendar` | ✅ | ✅ | ❌ |
  | `chronology` | `getRelated` | ✅ | ✅ | ✅ |
  | `forYou` | `getRecommendations` | ✅ | ✅ | ✅ |
  | `details` | `getDetails` | ✅ | ✅ | ✅ |
  | `airing` | `getAiringInfo` | ✅ | ✅ | ❌ |
  | *(no feature key)* | `getFriends` | ✅ | ✅ | ❌ |

  The `getFriends` row isn't a `FeatureKey`: the sidebar's Friends gate (T9)
  and the friends fan-out (T12, § Friends) read it, and the resolver never does. A
  provider's `TrackerCapabilities` says which members it implements today; it
  never claims one the matrix lacks (the matrix test checks every real
  provider).
- **Main** calls it through `src/main/trackers/feature-source.ts`:
  `storedFeatureSource(store, feature)` reads `trackerFeatureSource`, the
  primary as `resolvePrimary` answers it and each `<provider>User`. **The
  renderer** calls it through `useTrackersStore().featureSource(feature)` over
  the accounts state. Neither passes `capabilities`.
- **With no tracker connected every feature is null.** A caller with an
  account-less path (Shikimori's public franchise endpoint for chronology)
  falls back to it, not to "hide the feature".

**The `calendar` source** (#709): `CalendarView` gates on
`featureSource('calendar')` and reads `tracker:get-calendar`, which routes on
`storedFeatureSource(store, 'calendar')` at call time: Shikimori's handler
body, or AniList's calendar ([The calendar](#the-calendar-709)). MyAnimeList
has no schedule, so a MyAnimeList-only account gets the empty shape and the
view's not-available state.

**The `chronology` source** (#710): the detail page's Chronology panel reads
`tracker:get-related`, which routes on `storedFeatureSource(store,
'chronology')` at call time ([The chronology](#the-chronology-710)).
`shikimori` and `null` (no tracker) run Shikimori's public franchise read,
`anilist` the AniList walk (or Shikimori's franchise for a title AniList
doesn't map) and `mal` the MAL walk, which the panel loads on its first
expand.

**The `airing` source and auto-download.** The auto-downloader's one `airing`
dep is `createAiringDep({ store, providers })`: `source()` (the resolved
`airing` source at call time), `hasCredentials(id)` (`<provider>Credentials`
stored; for Shikimori, the tick's gate before #706, unchanged) and
`getAiringInfo(id, malId)`, that provider's member or null. The tick runs only
while the resolved source has credentials, never "any tracker has": an active
AniList session doesn't open it while an expired Shikimori is the source.
MyAnimeList can't be the source, so a MyAnimeList-only user's tick returns at
the gate with the same empty result as a signed-out one.

**`getAiringInfo` is cache-first for every provider** (`AiringInfo`'s doc
comment in `src/main/trackers/types.ts`, the contract #703 meets). It answers
from the tracker's own cached data (its list cache, then its details cache)
when that is no older than `AIRING_FRESHNESS_MS` (6 h), and makes a network
call only when there is none that fresh. AniList answers an on-list title from
`anilistUserRates`, with no request. It returns `{ episodesAired, episodes }`,
`episodes` null meaning "no cap", or null when the tracker has no data for the
title (the tick's `no-episodes-aired`). A read that throws (AniList's client on a
429, a 5xx or a dropped network) is that subscription's `error` outcome: the
tick goes on to the next one, saves `lastCheckedAt` and broadcasts its result,
and `setSubscription` refuses (null). Shikimori's is the auto-downloader's
read before #706, moved into the adapter: the `shikimoriAnimeDetails` entry,
refreshed through `refreshDetails` (`refreshShikimoriDetailsForMalId`) when it
is missing or older than 6 h.

**The `'rates-refreshed'` trigger.** Shikimori keeps its call in
`ipc/shikimori.ipc.ts` (`afterBackgroundRefresh`), so a Shikimori refresh
ticks once. For AniList, `createTickIfAiringSource({ store, runTick })` returns
`tickIfAiringSource(id)`, which runs one `'rates-refreshed'` tick only while
`id` is the resolved `airing` source; the AniList construction in `index.ts`
passes it as its instance's `onRatesRefreshed` (T2a's hook), which
`createAniListSyncService` chains after stamping `ratesFetchedAt`. MyAnimeList's
doesn't get it.

**Details.** `tracker:get-details(malId, trackerId?)` reads AniList's or
MyAnimeList's details cache (`anilistAnimeDetails`, `myanimelistAnimeDetails`)
and never calls the network. Each provider keeps that cache in its own shape
and normalizes an entry to the ambient `TrackerDetails` in its
`cachedDetails(malId)` member: plain-text `description`, `genres`, `status` in
Shikimori's words (`anons` / `ongoing` / `released`, null when unknown),
`episodes`, `episodesAired`, `kind` and `communityScore` (#772: the title's
community score on the 0–10 scale, AniList's `averageScore / 10` and
MyAnimeList's `mean` as is; null when unscored, so a 0 is null too).
`trackerId` defaults to the `details` source; for Shikimori it is null, since
Shikimori's details stay on `shikimori:get-anime-details`. That handler's miss
kicks Shikimori's walk as before, then answers the session's public read of
the title, or starts it (#784: in memory only, signed in or not; see the
open's read in [Shikimori](./shikimori.md#detail-prefetch-worker)). A miss
kicks that instance's `prefetchDetails` (except offline), and the write
arrives as `tracker:details-updated`. So does a stale hit (#744): the handler
answers the cached entry and, when the instance's `detailsStale(malId)` is
true, kicks the same `requestDetails`. The generic sync service carries both
halves:

- `cachedDetails(malId)` (the provider's member), `detailsStale(malId)` (the
  provider's optional member, `false` when absent: whether the entry should be
  fetched again) and `requestDetails(malId)` behind the handler. AniList's
  `detailsStale` is true for an entry lacking the `averageScore` key, one
  written before #772, and for an off-list read's memo answer once that title
  is on the list (#784). It has no age window: its prefetch walk still refetches
  past `DETAILS_STALE_MS` on its own. That is the one-time backfill: the first
  `tracker:get-details` on such a list title kicks one walk, which also selects
  every entry lacking the key and so refetches the whole list in `ceil(n / 50)`
  requests at `prefetch`. A selected entry lacking the key that a chunk answered
  with a `Page.media` array leaves out (the title left AniList, or its mapping
  changed) is stamped `averageScore: null` in the same `store.set`, with its
  `at` untouched, so it stops kicking walks; a chunk answered `media: null`
  stamps nothing. `DETAILS_STALE_MS` (7 days) is one window both providers
  import from `src/main/trackers/details-freshness.ts`;
- `broadcastDetails(malId, details)`: the `{ trackerId, malId, details }`
  broadcast on `detailsUpdatedChannel`, which a provider's details writer
  calls after its `store.set`. AniList's provider takes it as
  `onDetailsWritten`, called for each entry the prefetch or an on-list
  `getDetails` writes, and for an off-list title's in-memory read (#784);
- the deps `detailsUpdatedChannel` and `prefetchDetails`, which the AniList
  construction in `index.ts` passes (`requestPrefetch(malId)`: for a title
  off the list, which the list prefetch never fetches, one in-memory
  `background` read while signed in (#784); the running prefetch if there is
  one, so a miss never restarts the one Prepare for offline awaits; else a
  new one). MyAnimeList's construction passes them when #702 wires its
  provider, and its `getDetails` write calls `broadcastDetails`. The
  Shikimori construction doesn't get the channel, so its details stay on
  `shikimori:anime-details-updated` alone.

**`tracker:accounts-changed`** carries the same `TrackerAccountsState` as
`tracker:list-accounts`, built by the same `accountsState()`, so a field added
to the builder (#701's `secondTrackerEnabled` and `primaryCapable`, #702 and #703's
`newTrackerCardsEnabled`) reaches both. Every emit goes through one seam,
`trackerLifecycle.notifyAccountsChanged()`; `index.ts` passes the lifecycle
`broadcast` and the channel. It fires once after:

- a committed login (a switch included) and every logout but the
  never-connected no-op, an automatic primary reassignment included;
- each applied setter;
- a Shikimori session expiry (credentials cleared, user kept), from the
  `setOnSessionExpired` hook beside `broadcastSyncStatus`;
- an AniList session expiry (a 401 cleared the token, user kept), from the
  provider's `onSessionExpired` (#703), and each AniList "Needs setup"
  transition, from its instance's `onNeedsSetupChanged`;
- a vault read that finds a blob it can't decrypt (`credentialState:
  'locked'`), from the vault's `onLocked`;
- a `tracker:set-client-config` that changes MAL's "Needs setup".

Shikimori's classifier never returns `config`, so its "Needs setup" never
changes. #703 (T7) passes `notifyAccountsChanged()` as AniList's instance's
`onNeedsSetupChanged` (AniList never produces `config` either, so it stays
quiet) and calls it from its expiry handling; #702 (T6) does the same for MAL.

### The chronology (#710)

`tracker:get-related(malId)` returns the panel's `ShikiRelatedEntry[]`
(unchanged, so `ChronologyPanel.vue` is too) from the resolved `chronology`
source:

| Source | Branch |
|---|---|
| `shikimori` | 6.x's `shikimori:get-related` body (`services/shikimori-sync/chronology.ts`): the public franchise read, Shikimori's kind rule |
| `anilist` | The AniList walk (`trackers/anilist/related.ts`); a title the id map answers with no AniList id falls back to the Shikimori branch |
| `mal` | The MAL walk (`trackers/mal/related.ts`), from its 1-hour memory cache |
| `null` | The Shikimori branch, token-less, as for a logged-out user before #710 |

A failed read throws, at level 0 or mid-walk: there is no partial graph and
nothing is cached. An id-map lookup that fails throws too; only an answer that
omits the MAL id is "unmapped". One exception (#866): a 404 or 451 from the
Shikimori branch's franchise read (a title Shikimori hides: a banned genre, or
a censored one shown to a guest) is an empty chronology, with one
`[shikimori] chronology: not available <malId>` warning.

**One shared step.** Each branch builds a `ChronologyGraph` (`{ current, nodes,
edges }`, in `trackers/chronology.ts`) and `buildChronology(graph, deps)` does
the rest, reading no store:

- the BFS from `current` over `CANONICAL_RELATIONS` edges (a named export,
  which T11d imports): `sequel`, `prequel`, `side_story`, `parent_story`,
  `alternative_version`, `summary`, `full_story`, `spin_off`,
  `alternative_setting`;
- then nodes with `malId: null` are dropped (walked through, never returned),
  then nodes sharing a MAL id are deduped: the current node, else the one
  `isOnList` marks, else the lowest key (#703's rule);
- `isCurrent` and the `relation` labels (from edges out of `current`) compare
  node `key`s, AniList's media ids for AniList; `shikiAnime.id` is the MAL id;
- the date sort (null last), `EXCLUDED_KINDS` (`pv`, `cm`, `music`, never the
  current title), the smotret join and the status join.

The deps: `kindOf` (Shikimori's details cache, then its rate cache, then
smotret's type, then the node's localized kind, for the Shikimori branch; the
adapter's kind, then smotret's type, then null, `adapterKindOf`, for AniList
and MAL, so a connected Shikimori never overrides them), `statusByMalId`, and
`isOnList` (AniList: a media id in `anilistUserRates`). `tracker:get-related`
builds `statusByMalId` from the **primary's** normalized entries
(`trackerRates.primaryEntries()`, canonical statuses), empty with no primary;
6.x's `shikimori:get-related` used `shikimoriUserRates`' map. For a
Shikimori-only user the two are the same.

**`date` is unix seconds for every source**, in UTC: a partial date is the 1st
of its period (AniList's `startDate` with a null month or day, MAL's
`start_date` as `YYYY` or `YYYY-MM`), and no year is null.

**AniList.** Level 0 is `resolveRef(malId)` (the id map with #703's
duplicate-`idMal` rule); every level after it walks AniList media ids. Each
level is one `getRelatedBatch` request (`Page.media(id_in)`, chunked by 50,
ANIME edges only, token-less) at the `interactive` class, so a status change
queued during a walk waits behind at most one walk request. Only canonical
edges are walked, and the graph stops at 40 nodes (`ANILIST_WALK_CAP`). Nodes
with no `idMal` stay in the graph, so a special without one between two
seasons doesn't cut the second season off. `ANILIST_RELATION_MAP` (a named
export) maps all 14 `MediaRelation` values, as a live introspection listed them
on 2026-11-28 (`test/fixtures/anilist/media-relation-enum.json` holds the same
list, and the exhaustiveness test fails on a value with no row):

| `MediaRelation` | Canonical | Walked |
|---|---|---|
| `SEQUEL` / `PREQUEL` | `sequel` / `prequel` | yes |
| `SIDE_STORY` / `PARENT` | `side_story` / `parent_story` | yes |
| `ALTERNATIVE` | `alternative_version` | yes |
| `SUMMARY` / `SPIN_OFF` | `summary` / `spin_off` | yes |
| `COMPILATION` | `summary` (`A → B: COMPILATION`: B compiles A) | yes |
| `CONTAINS` | `full_story` (the inverse) | yes |
| `SAME_UNIVERSE` | `alternative_setting` | yes |
| `CHARACTER` / `OTHER` / `ADAPTATION` / `SOURCE` | the same, lowercased | no |

`format` is the kind, lowercased (`TV_SHORT` is `tv`, `MUSIC` is `music`, which
`EXCLUDED_KINDS` drops); the title is English, else romaji; `url` is `siteUrl`
and `imageUrl` `coverImage.large`. AniList walks aren't cached.

**MyAnimeList.** One `getRelated` read (`GET /anime/{id}?fields=title,
main_picture,media_type,start_date,related_anime&nsfw=true`) per node, each
awaited before the next is queued on the client's limiter (≥ 1 s apart), so a
MAL write waits behind at most one walk request. `relation_type` maps
one-to-one; `character` and `other` aren't walked. At most 15 nodes are
fetched (`MAL_WALK_CAP`). A node seen only inside a `related_anime` list
carries its id, title and picture: smotret's type and year stand in for its
kind and year, and its null date sorts it last. `media_type` `unknown` counts
as missing. The walked graph, before the status join, is kept in memory per
requested MAL id for an hour (`MAL_RELATED_TTL_MS`), never persisted.

**The renderer** (`use-chronology.ts`): `loadRelated` waits for the store's
`accountsLoaded`, then reads `featureSource('chronology')` once. A `mal`
source sets `relatedDeferred` instead of fetching, so the panel renders
collapsed with no count; its first expand (once per mount) fetches, and
`relatedDeferred` clears when that settles, so an empty or failed walk hides
the panel as a failed read does. Every other source fetches on open.

### For You (#711)

`tracker:get-recommendations({ force? })` serves the resolved `forYou`
source's feed (`src/main/trackers/recommendations.ts`). Shikimori's branch is
its own build (6.x's `shikimori:get-recommendations`), which the Shikimori
router hands in (`setShikimoriReader`), so it ignores `force` and keeps its
seeds, taste, cache and read-time filter. Since #717 its "already rated" set
is the same union as below, through `ratedMalIds()`, at build time and on
read. AniList and MyAnimeList share one builder over a per-provider source
(`trackers/anilist/recommendations.ts`, `trackers/mal/recommendations.ts`)
and the pure scorer in `recommendations.ts`:

- **Seeds and taste** come from the source tracker's own rate cache: the top 8
  titles with a score and a `completed` / `watching` / `rewatching` status
  (AniList's `REPEATING` and MAL's rewatch read as `rewatching`; scores are
  T0's 0–10, so an AniList `POINT_100` 85 is a 9). Genres come from that
  tracker's own details cache only, English for both, never mixed with
  Shikimori's Russian ones. A cold `anilistAnimeDetails` gives an empty genre
  profile until the prefetch fills it.
- **"Already rated" is the union**: every MAL id on any connected tracker's
  list, at build time (in the exclusion set, since `rankRecommendations` only
  checks the source's own) and in the read-time re-filter. A title on the
  Shikimori list never shows in an AniList-sourced feed, mirroring on or off.
- **Franchise exclusion** uses each seed's direct edges, from the same
  request: an edge excludes its node when its canonical relation is in
  `CANONICAL_RELATIONS` (`sequel`, `prequel`, `side_story`, `parent_story`,
  `alternative_version`, `summary`, `full_story`, `spin_off`,
  `alternative_setting`; AniList's through `ANILIST_RELATION_MAP`, so
  `COMPILATION` and `CONTAINS` exclude), and `character`, `other`,
  `adaptation` and `source` don't. AniList candidates and airing titles carry
  their own edges too: one whose `PREQUEL` or `PARENT` points at a rated title
  (the union) is dropped, which catches an airing S3 of a rated S2 that isn't
  a seed. A manga edge never counts (its MAL id is another id space).
- **AniList** reads the seed batch and the airing pool
  ([Capabilities](#capabilities)), at `interactive` for a build the view
  waits on and at `prefetch` for a cache-hit rebuild; candidates arrive with
  genres and `averageScore / 10`, so nothing is enriched, and nothing is
  written to `anilistAnimeDetails` (ToU).
- **MyAnimeList** reads each seed's `recommendations,related_anime` one request
  at a time, so a write queued meanwhile waits behind at most one. The nodes
  carry no genres or `mean`: a fresh `myanimelistAnimeDetails` entry fills a
  candidate in with no request, and the top 25 seeded candidates still
  lacking genres go through `getDetails` (cached, so a rebuild is mostly
  hits; a stale entry is read again). The airing pool is the airing ranking
  with genres and `mean`, so it is never enriched. Its nodes carry no
  relations, so **an airing sequel of a rated title that isn't a seed can
  reach MAL's row**: closing that would cost a details read per candidate.
- **Rank, split and resolve** as Shikimori's: the 10-title airing row, the
  40-title feed, `lookupByMalIds`, `RecommendationEntry`; a candidate with no
  MAL id is dropped. The airing pool failing degrades to the seeded pool.
- **The read path**: a cache hit is re-filtered and served; a cache the filter
  emptied, an empty one, or `force: true` builds synchronously. On a hit
  AniList rebuilds in the background and broadcasts
  `tracker:recommendations-refreshed`; **MyAnimeList never rebuilds on a
  hit**, since its limiter has no priority classes and a build (about 9 s
  warm, up to ~35 s cold) would queue ahead of the next mark-watched. Refresh
  passes `force`. One build per tracker and session generation at a time;
  concurrent reads share it, and a read after a logout and re-login starts
  its own rather than join the old account's.
  A build that fails (MyAnimeList's fails when every seed read failed, e.g.
  offline, rather than store an empty feed) answers the re-filtered cache and
  leaves it stored.
- **The session generation** (`lifecycle.generation`) is read when a build
  starts and again before its write: a logout or a switch meanwhile drops the
  result (no write, no broadcast, the caller gets `null`).
- **Invalidation**: a write into the tracker's rate cache (`onRateUpdated`)
  clears its feed. A list refresh (`onRatesRefreshed`) clears it only when the
  list's `(malId, status, score)` set moved since it was last seen (at the
  last build, write or refresh, or at startup), so an unchanged refresh keeps
  a MAL feed. Logout and switch reset it (`USER_SCOPED_STATE`).

## The renderer store

#697 (T4a) adds `useTrackersStore` (`src/renderer/src/stores/trackers.ts`),
the one place in the renderer that holds the `tracker:*` state. The one
component that calls the surface itself is the Settings → Trackers card
(below); [Renderer](./renderer.md) lists the store's state.
`useShikimoriStore` stays as a facade for the Shikimori-only data: it takes
rates, the queue length and the sync status from the `tracker:*` events
filtered to `trackerId: 'shikimori'`, and since #717 asks the `tracker:*`
channels for them too. Home and Library read `primaryRates` and load through
`refreshRates(primary)` (#698; [Renderer](./renderer.md) has the details).

- **Connected** means the account's `user` is set. An expired session keeps
  its user, so it stays connected and in `aggregateSyncState`. A changed
  `user.id` on a tracker that stays connected (an account switch) is a drop
  followed by a reload.
- **The queued overlay.** `rateFor(id, malId)`, `ratesFor(id)` (any connected
  tracker's rows: the list page, #707) and `primaryRates` (`ratesFor(primary)`)
  read the tracker's cache with its last queued `after` laid over it, as
  `projectRate` does in main. A title only in the queue reaches `rateFor` but
  isn't a row of `ratesFor` / `primaryRates`, since it has no `anime` block.
  `cardRateFor(smotretId, malId?)` (#783), the grids' card pill, reads one
  index built from the same overlay: by MAL id first (the queued `after`, then
  the row), then by `smotretAnime.id`. So a queued-only title is reached by
  MAL id only, with a `null` total, and a grid with no MAL id (Search,
  Library, "Recently added") shows it once the drain's row lands. Two rows on
  one smotret id: the later `updatedAt` wins. Null with no primary.
- **Loads.** `refreshRates(trackerId)` asks for the whole list (no `status`),
  applies the snapshot itself (a cold cache answers without broadcasting) and
  reuses a pending load. Main dedupes concurrent list reads too (§ The sync
  service, #767), so this reuse is no longer the only guard. A drop moves the
  tracker's epoch, so a reply sent before it changes nothing; a queue event
  during the load keeps its `queuedAfter` over the snapshot's.
- **Held titles.** `holdTitle(malId)` keeps a `tracker:get-rate` result per
  connected tracker for that title, refetched for every connected tracker on
  a rate update for it, a queue change that adds, changes or removes its
  entry, any `tracker:rates-refreshed`, and a primary change.
- **Feature sources (#706).** `featureSource(feature)` is the shared resolver
  over the store's `connected`, `primary` and `featureSources`. `canAutoDl`
  is the account half of the detail page's Auto-download gate: the `airing`
  source resolves (so that tracker has a user). `detailsFor(trackerId, malId)`
  reads `detailsByTracker`, which the eager `tracker:details-updated`
  subscriber upserts per tracker. `defaultFeatureSource(feature)` is the same
  call with that feature's override left out, the "Default (‹tracker›)" label
  of Settings → Trackers (#701).
- **Friends (#712).** `refreshFriends()` reads `tracker:get-friends` into
  `friendsByTracker` and `friendsSources`; `friends` is the cards merged in
  `TRACKER_ORDER`. The eager `tracker:friends-refreshed` subscriber replaces
  only that event's source, and a reply that a refresh overtook keeps the
  refreshed source's cards. A dropped tracker's cards go with it.
- **The multi-account controls (#701)** read `multiAccount`,
  `secondTrackerEnabled`, `primaryCapable` and `mirrorOn(id)`, and call
  `setPrimary`, `setMirror` and `setFeatureSource`, which go through #696's
  setters and leave the state to the broadcast. `openReconcile` is the
  store's `openReconcileSheet` (#708).
- **The reconcile review (#708)**: `reconcileOpenFor` (the sheet's tracker),
  `reconcileStates` (main's held review per tracker), `reconcilePicks` (the
  sheet's picks, skips included, kept for the session so Close resumes),
  `reconcileReadProgress`, and `openReconcileSheet`, `applyReconcile`,
  `cancelReconcile` and `reviewAfterConnect`. One eager
  `tracker:reconcile-progress` subscriber keeps the read counts and
  refetches the open sheet's rows on an apply event, throttled (#773): one
  get in flight per tracker, at most one a second, and one trailing get.
  Open, apply, Close and End review bump a per-tracker sequence and clear
  the pending trailing get, so an answer that lands after them is dropped.
- **A review in the background (#774)**: `reconcileTargets` holds each
  review's targets from the `apply` events whether or not the sheet is open
  (`sent`, `failed`, `queued`, `total`, `etaMs`, `final`), with no get. A
  `start` or `apply` reply seeds a target from its `settled`, and events win
  after that: a reply never takes back a `final`, since a `final` event can
  overtake the reply. An event for a review the store has let go of is
  ignored. `reconcileBackground` lists the reviews whose sheet is closed
  while a target isn't `final`. When the last target of such a review goes
  `final`, the store makes its one `tracker:reconcile-get` and sets
  `reconcileFinished`: sent is Σ `sent`; not sent is Σ (`failed` +
  `max(0, total − sent − failed)`), the second term being what a rejected
  run left out; to choose again is the rows `returned` with no `error`. It
  never latches on the counts. A completion get that fails is retried twice,
  a second apart, then given up on with a warning; an answer that lands
  after the state it was asked for was cleared is dropped. Opening the
  sheet, End review, the reviewed tracker's drop, a primary change, a logout
  or switch on the primary, and a `null` completion get each clear this
  state.
  `TrackerAccountCard`'s sign-in calls `reviewAfterConnect` with the auth
  result; `tracker:accounts-changed` never opens the sheet.
- **`accountsLoaded`** (#704) goes true in the same step that applies the
  first accounts payload (the init read, or a broadcast that beat it), or when
  that read fails, and never goes back. The detail page gates its rate panel
  on `anyAccount || !accountsLoaded`, so the flag, `accounts` and `primary`
  settle together and the panel never pops in late.

**The detail page's rate panel** (#704, `TrackerPanel.vue` with
`useTrackerRate`) edits the primary: it loads through `tracker:get-rate` once
`accountsLoaded` is true, saves through `tracker:update-rate` (the primary,
then the mirrors), follows `rateFor(primary, malId)`, and takes its offline
queue length, `sessionExpired` and sync state from the primary's entry. Its
`loading` is per mount, so from the second detail page on Continue still waits
for the primary's rate. A response is applied, and clears `loading`, only while
its tracker and MAL id are still current, so a late reply from the old primary
after a switch is dropped. `tracker:get-rate` answers the remote or cached row
without the queue on top (a remote row that differs from the cache also lands
in the cache, #752), so the panel lays the primary's queued `after` over
the reply, as `projectRate` does: a switch or a mount with a change still queued
shows that change, and a Save can't write the remote value back over it. The
AniList "Open ↗" link needs the result's `mediaId` and is hidden without it.

A `values: null` answer (#770), the primary's positive "no row", shows "Not on
your list" (`notOnList`) with no status selected, and the Save button reads
"Add to list", disabled until a status is picked. The episode nudge may
pre-select one; nothing is written until the button is pressed, and that save
creates the row through the same `tracker:update-rate`. A failed read (a
rejected or `null` `tracker:get-rate`) is not that answer: the form also has no
status (`rateStatus` is `null`), but the button stays "Save", disabled the same
way, so an unread row is never offered an add.

**The mirror chips** (#705, `TrackerMirrorChips.vue`) sit under the panel's
header with two or more trackers connected (`multiAccount`), one per
connected tracker that isn't the primary, in tracker order; with one tracker
the component isn't mounted, so it holds no title and reads nothing. Each
chip holds the title (`holdTitle`) and shows the badge, then `status ·
eps/total · score` from `rateFor` (the total is the entry's `anime.episodes`,
else the page's; online, its held `get-rate` read has already landed in that
cache, #752), then its state: queued, stale, "Session expired" or "Needs
setup" (from `syncStatusFor`, each a link to that tracker's Settings →
Trackers card), and "mirroring off" when its toggle is off. `unmapped`
replaces the values with "Not on ‹tracker›" and offers no copy; a mirror with
no row reads "Not on your list" (#770). A non-empty `differs` gives the chip a
warning accent and a "Copy from primary" button ("Add from primary" on a chip
with no row: the same copy, which creates it), disabled while the copy runs;
the chip computes no difference itself, so a pending mirror write that already
matches shows only the queued icon.

**The sidebar, the player and Watch Together** (#699). The sidebar's footer
chip shows when `anyAccount`, with the primary account's nickname and avatar,
and reads `aggregateSyncState`. With one tracker it is the chip it always was;
with two or more it opens a per-tracker popover (`TRACKER_LABELS` names).
While a reconcile review has a target that isn't `final` (#774), `synced` and
`pending` read as `syncing`, labelled "Syncing… N left": N is the summed queue
lengths plus each such target's `max(0, total − sent − failed − queued)`, so
a queued winner counts once. `session-expired` and `needs-setup` keep their
state and label, and with no review every label is as before. The popover
adds one row per background review, "Reviewing ‹tracker› vs ‹primary›
(primary)", with Open, Stop (End review, after an inline confirm) and a line
per unfinished target. A review that finishes there leaves a summary toast
(`ReconcileToast.vue`) in the bottom slot. The player calls
`tracker:mark-episode-watched` and reads no tracker state: main decides who to
mark, and with nothing connected the call resolves `null`. The
Watch Together nickname is the primary's, seeded only into an empty username:
the Settings tab reads the store, while the view and `useSyncplayClient` read
`tracker:list-accounts` once at connect. The cleanup prompt stays in each
tracker's primary branch, so its smotret title is the primary's own cache row
(Shikimori's today; AniList's and MAL's primary branches must pass theirs).

**Emit order is a contract.** A drain broadcasts the cache update
(`tracker:rate-updated`) before the queue change
(`tracker:offline-queue-changed`). The two are separate IPC messages, and the
overlay goes when the queue change lands, so the opposite order would let Vue
render the stale cache value in between. Shikimori's drain follows it; T6/T7's
drains (#702, #703) must too.

**A queue-only title reads `null` after its create settles.** The create
branch of a drain has no cache row to reconcile, so it emits no
`tracker:rate-updated`, only the queue change. `rateFor` goes from the queued
values to `null` and stays there until the next `tracker:rates-refreshed`
carries the row. Nothing in the drain triggers one; this is accepted for now.

## Settings → Trackers

#700 (T5a) moves the Shikimori account out of Settings → Connectors (which
keeps the Anime 365 token) into a Trackers tab right after it
(`TrackersTab.vue`), as a generic `TrackerAccountCard` keyed by `trackerId`.
#703 (T7) adds the AniList card (`AniListConnectForm.vue`) and #702 (T6) the
MyAnimeList card ([below](#the-mal-card)), in that order under Shikimori's,
both shown only while the accounts state's `newTrackerCardsEnabled` is true,
which it is in every build since 7.0.0 (before that, a Shikimori-only user of
a packaged build saw the one card). #701 (T5b) adds the multi-account controls
below.

- **States** come from `useTrackersStore` for the card's tracker: the
  account's `user` (Connected, or not connected), and from its
  `aggregateSyncState` row or the account, Session expired and Needs setup.
  The expired card's pending count is the row's `queueLength`.
- **Channels.** Logout (`{ pending }`) and the kept-changes rows use
  `tracker:logout`, `tracker:get-parked-queues` and
  `tracker:discard-parked-queue` with the card's `trackerId`; a bucket's
  `ownerId` is a string, so the card compares `String(user.id)`. The rows
  reload on `tracker:offline-queue-changed` for that tracker, the card's one
  subscription.
- **The connect body** is the tracker's own component, passed to the card
  (`tracker-connect-form.ts`: the card's `complete(signIn)` reads the previous
  account before the sign-in, for the switch prompt). Shikimori's,
  `ShikimoriConnectForm.vue`, stays on `shikimori:get-auth-url` /
  `shikimori:exchange-code` for good: `tracker:begin-auth` refuses while
  offline, and the code paste must behave as in 6.x.
- **The facade's `user`.** Nothing derives `useShikimoriStore().user` from the
  accounts broadcast, so the Shikimori card calls `refreshUser()` after a
  connect, after every logout and on mount when it is unset.
- **Copy.** `TRACKER_LABELS` (`src/shared/trackers/labels.ts`) names a
  tracker in UI copy: the card and `TrackerPendingDialog` take the card's
  tracker, and the Work offline note and the cleanup prompt take the primary
  (`usePrimaryTrackerLabel`, Shikimori's while there is none). Main's
  `SESSION_EXPIRED_MESSAGE` and `NOT_CONNECTED_MESSAGE` point at
  Settings → Trackers.

### Multi-account controls

#701 (T5b) adds the controls for two or more connected accounts (an expired
one counts, as `anyAccount` does). With one account or none the tab is
exactly T5a's. None of them uses `autoSave`, since `set-setting` refuses
these keys: each calls a `useTrackersStore` action (`setPrimary`,
`setMirror`, `setFeatureSource`) that calls #696's setter, the store follows
the `tracker:accounts-changed` it emits, and the "Saved" toast flashes when
the setter resolves.

- **The primary.** Each connected card shows a "Primary tracker" radio and the
  primary a "Primary" badge. The radio is offered only for a tracker in the
  accounts state's `primaryCapable`: the trackers whose primary writer the
  fan-out has registered (`TrackerFanOut.hasPrimaryWriter`). `applyChange`
  throws for a primary with no writer, so a tracker without one is never
  offered. Today all three register one (Shikimori's router, `index.ts` for
  AniList, `createMalTracker` for MAL).
- **Disconnecting the primary.** When the logout resolves with
  `needsPrimaryChoice`, `TrackersTab` opens `TrackerPrimaryDialog` ("Which
  tracker becomes primary?") over the remaining trackers that can be primary,
  with the interim primary main already wrote (the first of them in
  `TrackerId` order) pre-selected. It has no Cancel: closing it, or Confirm on
  the interim, keeps that tracker and calls nothing; Confirm on another calls
  `tracker:set-primary`. A rejected logout, or one that left fewer than two
  candidates, opens nothing. A non-empty queue still asks through
  `TrackerPendingDialog` first.
- **The mirror toggle**, on every connected card but the primary's: "Mirror
  changes to this tracker", on unless `trackerMirror` says false. Switching it
  off asks for the count (`tracker:set-mirror(id, false)`) and opens
  `TrackerPendingDialog`'s `mirror-off` mode, even at 0: "Stop mirroring to
  ‹tracker›?", naming the changes mirrored from the primary, with Cancel and
  Stop mirroring. Cancel calls nothing more. Stop mirroring sends
  `{ confirm: true }`; main writes the flag off, then discards the mirror
  queue under the tracker's lock. The card then reports the result's
  `discarded` ("4 changes discarded", nothing at 0), never the dialog's count.
- **Switching it back on** returns `offerReconcile`. The card shows "Review
  differences with ‹primary›?" (Review, Not now) only while the store's
  `openReconcile` is set, which #708 (T10) does; Review opens the sheet for
  that tracker.
- **Review differences** (#708): each non-primary card re-runs the review for
  its tracker. With one account it isn't there.
- **Feature sources**, a group below the cards: one row per feature key
  (Calendar, Chronology, For You, Details, Auto-download episode counts for
  `airing`), listing the connected trackers `isCapable` allows. One is plain
  text and none hides the row. Otherwise a select: "Default (‹tracker›)" first,
  which clears the override, labelled from the store's `defaultFeatureSource`
  (`resolveFeatureSource` with that feature's override left out), then each
  tracker. An override naming a disconnected tracker stays stored; the select
  shows Default.

## Boot, the online edge and Prepare

`src/main/services/trackers/edges.ts` (#693, T2c) decides which trackers take
part in the three places that used to know only Shikimori's queue. Connected
means the tracker's `<provider>User` key is set (`isTrackerConnected`).

- **Shikimori takes part signed in or not**, as in 6.0.21: its drain returns at
  its own guard when signed out. Every other tracker takes part only while
  connected (`edgeTrackers`). A Shikimori-only profile behaves exactly as
  before.
- **The list is read when each edge fires**, not when it is built, so a
  tracker connected later joins the next boot or online edge.
- **Boot** (`bootDrain`): each tracker with a non-empty queue starts its timer
  and kicks one drain. Each iteration has its own `try/catch`, so a
  synchronous throw from one tracker's `getQueueLength()` or
  `startSyncTimer()` logs `[trackers] <Name> boot drain failed:` and the next
  tracker still drains.
- **The online edge** (`kickoffTrackers`, `kickoffEntry`): one
  `KickoffTracker` per tracker, `{ drainLabel, drain, prefetchLabel,
  prefetch? }`. Each drain runs in its own `run()`, so a synchronous throw
  never skips the next tracker. An expired session or a 401 rejects inside the
  drain's promise and is contained by the drain's own guards either way. Every
  `prefetch` fires at the same `PREFETCH_STAGGER_MS` mark, 10 s after the
  edge, not one after another; an entry without one schedules no timer, and
  `onOffline` clears every pending one. Shikimori keeps its labels
  (`'Shikimori queue drain'`, `'details prefetch'`); every other tracker is
  `'<Name> queue drain'` / `'<Name> details prefetch'`. Shikimori's and
  AniList's entries have a prefetch: `kickoffTrackers` takes AniList's as
  `{ anilist: () => anilistProvider.prefetchDetails() }` (#703; list titles
  only, per the AniList terms of use). The generic instance has none, so MAL's
  entry has none.
- **Prepare for offline** is the exception to "read at the edge": steps are
  registered once at module load and `registerStep` rejects a duplicate id.
  So `registerTrackerRatesSteps` (`prepare-offline/wiring.ts`) registers one
  `createTrackerRatesStep` (`steps/tracker-rates.ts`) per known tracker but
  Shikimori, connected or not, right after `shikimori-rates`, and the step's
  `joinsRun()` (its tracker is connected when the run starts) is the only gate.
  The ids are `anilist-rates` / `mal-rates`, the labels `AniList rates` /
  `MyAnimeList rates`; `prefetch` and `abortPrefetch` are optional deps, and
  without them the step runs two phases (`total: 2`). AniList's step gets
  both from the wiring's `prefetch` map (#703), so it runs three phases;
  aborting the run aborts the prefetch, and its queued `prefetch`-class
  requests leave the limiter. A tracker that disconnects mid-run has already
  joined, and its step reports "Not logged in". `shikimori-rates` is unchanged
  and always joins.

The fan-out's `syncServices()` holds Shikimori's, AniList's (#703) and MAL's
(#702) instances, so `anilist-rates` and `mal-rates` register and their
queues take part in the boot drain and the online edge, each only while its
tracker is connected. A Shikimori-only profile never joins either.

## AniList

#703 (T7) adds AniList as a `TrackerProvider`, with its own sync instance and
queue, one host-wide rate limiter, the MAL → AniList id map, the capabilities
later slices consume, and a Settings card. The code is in
`src/main/trackers/anilist/`: `client.ts` (the GraphQL transport), `limiter.ts`
(the host limiter), `id-map.ts`, `provider.ts`, `queries.ts`, `classify.ts`,
`errors.ts`, `sync.ts` (the instance) and `events.ts` (its broadcast bridge).
The primary branch is `services/trackers/anilist-primary.ts`.

### Sign-in and the session

- **The implicit grant.** The client ID `57991` ("anime-dl") is a constant in
  `client.ts`; there is no secret. `tracker:begin-auth('anilist')` opens
  `https://anilist.co/api/v2/oauth/authorize?client_id=57991&response_type=token`,
  and AniList's pin page shows the token to copy. `tracker:complete-auth`
  takes the pasted token, trimmed, and checks it with `Viewer` before anything
  is stored.
- **What is stored.** `anilistCredentials` (vault) is `{ accessToken,
  expiresAt }`, with `expiresAt` the JWT's `exp` in ms, decoded from the
  payload segment and not verified (the token only ever goes back to AniList).
  A token whose payload doesn't decode is still accepted, with `expiresAt:
  null` and no expiry warning. `anilistUser` is the `TrackerUser` plus the
  `Viewer`'s `scoreFormat` and `displayAdultContent`, and `tokenExpiresAt`, the
  same `exp` in plain text: the accounts state reports it as the account's
  `sessionExpiresAt` without decrypting the vault.
- **A rejected token.** Any `Viewer` failure but `network`, `server` and
  `rate-limit` (a 403 while the API is down included) is "That token wasn't
  accepted", class `auth`; a transient failure keeps its class, so the user
  retries rather than re-pasting. Nothing is stored either way, and a rejected
  paste never reaches the session-expiry path.
- **The 1-year token** has no refresh and no scopes, so it is full account
  access. The card warns from `expiresAt − 14 days`: an amber "Expires ‹date›"
  chip, "Your AniList sign-in expires on ‹date›. Sign in again to keep
  syncing.", and Sign in again, which runs the same flow.
- **401 → Session expired, the token cleared.** A request whose token AniList
  refuses (HTTP 401, any `errors[].status` 401, or an `Invalid token` message)
  sets `anilistSessionExpired`, clears `anilistCredentials`, keeps
  `anilistUser` and the queue, and calls the provider's `onSessionExpired`
  (`index.ts`: the sync status, then `notifyAccountsChanged()`). The limiter
  rejects every queued request carrying that token unsent. The clear runs only
  when the refused token is still the stored one (a vault read and a blob
  compare), so a 401 for an account switched away from, or a refused paste,
  clears nothing.
- **The session** is `AniListSession = { token, userId }`. `auth()` reads
  `anilistUser` before its first `await` (the vault read), so `userId` is the
  owner the drain read at its presence check; a null user throws `Not logged
  in to AniList`, and an empty or locked credential throws the session-gone
  error (`isSessionGone`, class `auth`). Every data member takes the session
  first and never re-reads the credential or the user.
- **The card flag.** `newTrackerCardsEnabled(isPackaged)`
  (`src/main/trackers/flags.ts`) is true packaged and unpackaged since 7.0.0,
  after #698 (T4b), #699 (T4c) and #704 (T8a) landed. `index.ts` computes it
  once and passes it through `AppDeps` and the lifecycle; the accounts state
  carries it, the renderer shows the AniList card only while it is true, and
  `tracker:begin-auth` / `tracker:complete-auth` refuse AniList and MAL while
  it is false.

### The GraphQL client and the host limiter

- **Every request** is a POST of `{ query, variables }` to `anilistOrigin()`
  (`https://graphql.anilist.co`, or `ANIME_DL_ANILIST_ORIGIN` unpackaged)
  through `fetchWithTimeout`, so the offline refusal, the timeouts and the
  network observer apply. A user call carries `Authorization: Bearer`; the id
  map, airing, details, calendar, relations and recommendations reads send no
  token. Any `errors[]` entry fails the call, a 200 included, with an
  `AniListApiError` (a `TrackerApiError`, so `isNetworkError` excludes it)
  carrying the HTTP status, `errors[0].status` and the scrubbed, truncated body.
- **One limiter for the host** (`anilistLimiter` in `client.ts`): every call
  goes through it, whichever instance, capability or prefetch makes it. One
  request is in flight at a time, spaced at least `60 s / limit` apart, with
  the limit seeded at 30 a minute and re-seeded from `X-RateLimit-Limit`.
- **Priority classes**: `interactive` (user reads and writes, the drain,
  `Viewer`, the cold and event-driven list reads) > `reconcile` (T10's paging) >
  `background` (`get-rates`' cache-hit list refresh, #769) > `prefetch`
  (details, id-map warmup). A lower-class request never runs while a higher
  one waits; within a class, FIFO. An id-map lookup takes its caller's class.
- **The window.** `X-RateLimit-Remaining: 0` holds the whole queue until
  `X-RateLimit-Reset`. A 429 is host-wide too: every class waits for
  `Retry-After`, else until `X-RateLimit-Reset`, else a 10 s backoff, and the
  rate-limited request goes back to the front of its class. After 3 retries
  the 429 is the answer (`rate-limit`). Every wait is clamped to 60 s, so a
  skewed clock can't park the queue for hours.
- **A 403 is not a 429**: it carries no rate-limit headers, so it is answered
  at once, with no retry and no pause, and classifies as `rate-limit`; the
  drain aborts and the next tick tries again.
- **Abortable.** A queued request whose signal aborts leaves the queue, so
  Prepare's Cancel and an abort of the details prefetch leave no work behind.

### The id map

- **MAL → AniList** through `Media.idMal`: `Page(page: 1, perPage: 50) {
  media(idMal_in: $ids, type: ANIME) { id idMal } }`, chunked by 50 (`perPage`
  is capped there), matched on `idMal` because results come out of order and
  unknown ids are omitted.
- **Duplicate `idMal`.** Nothing makes `idMal` unique. Of two media for one MAL
  id the map keeps the one on the user's list, otherwise the lowest `id`; the
  list read applies the same rule to two entries with different `mediaId`s.
- **`anilistIdMap`** is `{ [malId]: { anilistId, at } }`. Only a successful
  lookup that omits an id records a negative entry (`anilistId: null`), which
  expires after 7 days; a lookup that fails records nothing, and the drain
  applies that failure's class. Every list read seeds it, and it survives a
  logout.
- **Never filtered by `isAdult`**: no document carries it, so adult titles on a
  Shikimori list map. `displayAdultContent` applies only to For You, Calendar
  and activity, client-side. Shikimori's own list read is unfiltered too: it
  sends no `censored` (#866).
- **"Not on AniList"**: `hasTitle(malId)` is false for a fresh negative entry,
  so the fan-out queues no mirror for it; `getEntry` throws an `item`-class
  error for it (the drain drops the item), and `tracker:get-rate` answers
  `{ values: null, stale: false }` with no `mediaId`. A cold map offline queues
  by MAL id, and the drain resolves it at `interactive`.

### The list

- **Read**: `MediaListCollection(userId, type: ANIME, forceSingleCompletedList:
  true, perChunk: 500, chunk)`, following `hasNextChunk`, scores as
  `score(format: POINT_100)`. Custom lists are skipped and entries deduped by
  `mediaId`. An entry with no `idMal`, and the higher media id of two sharing
  one, are left out and counted in the refresh log line (`[anilist] list
  refresh: …`).
- **Known gap of the MAL-keyed model: entries with no `idMal`** (AniList-only
  titles) never reach the normalized list, so an AniList-only user doesn't see
  them in the Home rail, the Library tabs or the list view. An AniList-native
  key would change every store key #690 defines; it is a follow-up.
- **Normalized**: `malId` = `media.idMal`, `remoteId` = the list-entry `id`,
  `updatedAt` = `updatedAt × 1000`; `anime.title` is English, else romaji;
  `poster` is `coverImage.large`, an absolute URL; `kind` the `format`;
  `episodesAired` as `getAiringInfo` counts it. `native` is the `MediaList`
  row, untouched, and the cache row is `{ entry: native, smotretAnime }`.
- **`getEntry`** reads `MediaList(userId, mediaId) { id status
  score(format: POINT_100) progress repeat updatedAt }`; its "not found"
  (`errors[].status` 404) is null, the drain's create branch. An `auth`-class
  refusal (the revoke's 400, a 401, the dead-token rejection) is rethrown as the
  session-gone error with the refusal as its `cause` (#740), so the read that
  finds the token refused answers as every later one does once the credential
  is cleared: `tracker:get-rate` from the cache, stale, and the primary
  branch's cold-cache read with the create rule, queued. It doesn't wait for
  the clear (`onTokenRejected` runs it on its own), and `isSessionGone` and
  the sync service's `isQueueableError` are unchanged. The drain still aborts
  on it as `auth`, but its `lastSyncError` is now the session-expired message
  ("AniList session expired — sign in again in Settings → Trackers"), no
  longer `AniList API error: 400 — Invalid token`; the raw refusal still
  reaches the drain's `console.warn` as the error's `cause`.
- **`upsertEntry`** sends `SaveMediaListEntry(mediaId, …)` with only the
  changed fields: `status`, `progress` for `episodes`, `scoreRaw = appScore ×
  10` for `score` (never `score`), and `repeat` for `rewatches`. A status
  write also sends `progress` and `repeat` (#765), never `scoreRaw`: AniList
  rewrites both on a status change it gets without them, and a status-only
  `REPEATING` reset progress to 0 on the 2026-11-28 run. `REPEATING →
  COMPLETED` overrides even explicit values (progress to the media's episode
  count, `repeat + 1`), so when a status write's returned `progress` or
  `repeat` differs from what was sent, `upsertEntry` sends one status-less
  `SaveMediaListEntry` with just the fields that came back different, at the
  same priority, and returns that write's entry. A status-less write keeps
  what it sends. With nothing changed it writes nothing and reads the entry
  back. It returns the entry with `getEntry`'s selection, which the drain
  adopts: the stored POINT_100 score and the list-entry `id` (the `remoteId`
  T10's `deleteEntry` needs). The provider's `readbackFields` are `episodes`
  and `rewatches`: the drain compares them on that entry (see
  `onItemSettled`).
- **Known side effects, not avoidable from the API.** `REPEATING →
  COMPLETED` posts a "rewatched" activity on the profile, and a write with
  `status: COMPLETED` fills a null `completedAt`. The corrective write can
  post a "watched episode N" activity of its own. The app doesn't read, send
  or compare dates.
- **`deleteEntry`** sends `DeleteMediaListEntry(id)` with the list-entry id; a
  404 means already gone and counts as success.
- **The rewatch count** is translated on every read and write, so the cache,
  the mirrors and T10 all see the app's count-at-start (`nextWatchedRate`).
  `ANILIST_REPEAT_SHIFT` is the shift on a `REPEATING` entry: 0 (the identity)
  until the verify task below decides it. Every status write sends `repeat`
  (#765), at any shift, so under a shift of 1 a write into or out of
  `rewatching` moves the native count even when the app's doesn't change.

### Statuses, scores and lossy scales

The status table is [below](#statuses-and-scores). Every read is POINT_100 and
the user's `scoreFormat` only gives the scale's precision, so an untouched
POINT_100 85 (app 9) is never part of `changedFields` and is never rewritten
by an episode bump. **On a lossy scale** (`POINT_5`, `POINT_3`) a written
`scoreRaw: 70` is stored at the scale's step (80, 85) and reads back as a
different app score (8, 9). The cache adopts what the server returns, so the
app's 7 becomes the read-back value and a second drain sends nothing. T10's
review treats that read-back as no diff. The cache codec keeps a stored raw
while it still reads as the app score, else stores the app score on the
format's step.

### The primary branch

`createAniListPrimary` is AniList's writer for `applyChange` (#692),
registered as the AniList fan-out entry's `writePrimary`. It is queue-first:
every user change to an AniList primary is queued through the instance's
`enqueue` (the append, the cache patch and the broadcasts in one step) and the
drain sends it, where Shikimori's branch sends live. AniList allows 30 requests
a minute, and a live send would spend two on every edit (the `MediaList` read
and the write); the drain sends only the changed fields through the limiter,
and a status change also carries `progress` and `repeat` (#765).
The entry is field-scoped (`fields`, no `via`): the fields that differ from
AniList's projection. So the drain's drift check keeps a progress the server
has moved past, and a mark-watched never lowers it. With no row, cached or
queued, the branch reads the live entry once (a cold cache can't tell a title
off the list from a list not loaded yet, and a create-rule entry against a
row the server has would drain as drift and send nothing); with no live entry
either, or offline, it takes the create rule, all four fields. A switch
during that read parks the change for the account it was made on. It stamps
`anilist:<userId>:<malId>`, calls `maybeBroadcastCleanupPrompt` with the
AniList row's own `smotretAnime`, and returns its `basis` and `after` (the
values are its `result`), which feed the mirrors as Shikimori's do. A set for
a title not on AniList throws; a mark-watched for one is null.

### Capabilities

- **`getAiringInfo(malId)`** (T11a's `airing`) is cache-first: an on-list
  title answers from `anilistUserRates` while the list cache is younger than
  6 h, an `anilistAnimeDetails` entry younger than 6 h answers next, and only
  then one `Page.media(idMal_in)` read at `interactive`. The cache's age is
  `ratesFetchedAt`, in memory on the provider, stamped when `refreshRates`
  writes the list (the instance's `onRatesRefreshed`, before any caller's), 0
  at boot. Aired is `nextAiringEpisode − 1`, else a `FINISHED` title's total,
  else 0; `episodes` can be null. An off-list answer is kept in memory only.
- **`getDetails` and the prefetch.** `prefetchDetails` fetches the list
  titles' description and genres in batches of 50 at `prefetch`, never beyond
  the list (ToU clauses 2 and 3), returns early offline, and is abortable
  (`abortPrefetch`). It is the AniList entry's `prefetch` on the online edge
  and the third phase of the `anilist-rates` step, and a logout or a switch
  aborts it. A `tracker:get-details` miss goes through `requestPrefetch`,
  which joins a running prefetch rather than restarting it. Each entry it
  writes, and an on-list `getDetails` write, is broadcast as
  `tracker:details-updated` through `onDetailsWritten` (#706);
  `cachedDetails(malId)` maps an entry's AniList status (`FINISHED` →
  `released`, `RELEASING` / `HIATUS` → `ongoing`, `NOT_YET_RELEASED` →
  `anons`, `CANCELLED` → unknown) and strips the description's markup.
- **An off-list title's read (#784).** A `tracker:get-details` miss for a
  title not on the list makes one `fetchDetails([malId], 'background')`
  instead of a walk, de-duplicated while in flight. It runs only while
  signed in (`storedUser()`): nothing is sent for a user who hasn't connected
  AniList, whatever the renderer asks. The answer is kept in the provider's
  `offListDetails` map, never under `anilistAnimeDetails` (ToU), and goes out
  through `onDetailsWritten`. `cachedDetails` answers from that map on a
  store miss, so reopening a title still off the list sends nothing. A memo
  answer for a title that has since joined the list counts as stale
  (`detailsStale`), so the handler answers it and still kicks the walk that
  stores its entry. A chunk that answered without the title memoizes `null`,
  so it isn't asked again this session; a request that threw memoizes
  nothing. `background` puts it under the user's reads and writes and T10's
  paging, and above the walk and the id-map warmup, on the shared 30/min
  budget.
- **`getCalendar`**: `Page.media(id_in)` with `nextAiringEpisode`, chunked by
  50, matched on `id`, adult titles filtered by `displayAdultContent`.
- **`getRelated(ref)`** returns `Media.relations` edges with MANGA dropped,
  raw-typed; **`getRelatedBatch(anilistIds, { priority })`** (T11c's walk) the
  same per media, matched on `id`, a node with no `idMal` kept.
- **`getRecommendations(seedMalIds, { priority })`** (#711): one
  `Page.media(id_in)` request on the seeds' AniList media ids from positive
  `anilistIdMap` entries only (a seed with none is skipped and logged; never
  a lookup, a MAL id or the list-entry id), each seed's own `relations` and
  `recommendations(sort: RATING_DESC, perPage: 10)`. Deleted media
  (`mediaRecommendation: null`), non-anime and, unless `displayAdultContent`,
  adult nodes are left out. **`getAiringPool({ priority })`**: `Page.media(type:
  ANIME, status: RELEASING, sort: POPULARITY_DESC)`, 30, adult titles
  filtered. Both select genres, `averageScore` and the candidate's own edges
  inline. [For You](#for-you-711) consumes them.
- **The friends reads (#712)**, all session-first, at `interactive`, and each
  checking `errors` on a 200:
  - **`getFriends(session)`**: `Page.following(userId)`, paged on
    `pageInfo.hasNextPage` up to **4 pages of 50 (200 users)**; a fifth page
    is logged as a truncation and not read. Each user is `{ id, nickname,
    avatar, titles, mean }`: `titles` is `statistics.anime.count`, and `mean`
    is `statistics.anime.meanScore`, which takes no `format` and is on the
    0–100 scale, divided by 10 here.
  - **`getFriendsRates(session, malId)`**: **one page of 50** of
    `Page.mediaList(mediaId, isFollowing: true)` with the AniList id from the
    id map, `score(format: POINT_100)`; a title the map knows isn't on AniList
    is `[]` with no request. No adult filter: the user is on that title.
  - **`getFriendsActivity(session)`**: **up to 50 rows, from at most
    `MAX_ACTIVITY_PAGES` (2) pages** of `Page.activities(isFollowing: true,
    type_in: [ANIME_LIST], userId_not: $userId)` with the session's user id,
    adult media dropped unless `displayAdultContent`. Live AniList honours
    `userId_not` (§ Verify tasks settled). Page 2 is read only when more
    than `PAGE_SIZE / 2` (25) of page 1's rows were the viewer's and
    `hasNextPage` is true; rows are de-duplicated by `id` (a new activity
    between the two requests shifts the offset) and cut to 50. A failed page
    2 is logged and page 1's rows are returned, except an `auth`-class
    refusal, which rejects the read as page 1's would. Each page logs its row
    count and how many of those rows were the viewer's (`[anilist] activity:
    page n, …`).
  - `isFollowing: true` also answers the viewer's own rows (seen on a real
    account with no follows), so both reads drop rows whose `user.id` is the
    session's. On the activity page those rows take page slots, which is what
    `userId_not` and the second page pay back. `Page.following`'s `userId` is
    `Int!`, and a document that binds it to a nullable `$userId` is a 400 before
    it runs.

### The calendar (#709)

`tracker:get-calendar`'s AniList branch (`trackers/anilist/calendar.ts`,
`createAniListCalendar`), built in `index.ts` next to the provider. The
Shikimori branch is 6.x's `shikimori:get-calendar` body
(`services/shikimori-sync/calendar.ts`), unchanged.

- **Tracked set:** AniList's own list, `anilistUserRates`: the rows whose
  canonical status is `watching`, `rewatching` or `planned`, by their AniList
  media id. An empty cache is filled first through the instance's
  `fetchAndCacheRates` (it needs the token); a failed read logs
  `[anilist] calendar: rate fetch failed:` and the calendar is empty.
- **One request per 50 tracked titles:** the provider's `getCalendar`,
  `Page(perPage: 50) { media(id_in: $ids, type: ANIME) { … nextAiringEpisode
  { episode airingAt } } }`, at `interactive`, with no paging. It gives one
  next airing per title, matched on `id`; `Page.airingSchedules` isn't used
  because it returns every scheduled episode (500 for Detective Conan).
- **Dropped:** a title with `nextAiringEpisode: null`, a media with no
  `idMal`, and an `isAdult` one unless the `displayAdultContent` cached with
  `anilistUser` is on (the pure mapping filters, as the provider does).
- **Mapping** to `CalendarEntry`, no shape change: `malId` is `idMal`;
  `animeId` and the poster come from `lookupByMalIds`, with
  `coverImage.large` as the fallback; `name` is `titleOf` (English, else
  romaji); `kind` is `format` lowercased (`TV_SHORT` → `tv_short`);
  `episodeInt` is `String(nextAiringEpisode.episode)` and `nextEpisodeAt` the
  ISO string of `airingAt * 1000`; `userStatus` is the rate's canonical
  status.
- **Token:** the calendar query is sent with no token, so the calendar keeps
  working through an expired AniList session, as Shikimori's public
  `/api/calendar` does. This follows the open verify task below (whether
  unauthenticated `Page.media` hides adult titles), whose default is no
  implicit filter; if the probe finds one, the query switches to the token
  when one is present, retried once without it after a 401.
- **Cache:** the shared `serveCalendar` rules (`trackers/display-snapshots.ts`):
  a 5-minute TTL, the snapshot served stale offline and after a failed fetch,
  `force` bypassing the TTL online. It is invalidated (marked, not dropped)
  at every site that can change the tracked set, through the AniList
  instance's hooks (`anilistCalendarSyncHooks`, spread into its construction
  in `index.ts`): `onRateUpdated` (a live or queued edit's cache patch, the
  drain's reconcile) and `onRatesRefreshed` (a list refresh, then T11a's
  `tickIfAiringSource`). An invalidation that lands while a fetch is in
  flight is kept (#747, `createCalendarCache`): the fetch stores its result
  already invalidated, so the next online read refetches, the very first
  fetch included; the call that raced the edit still returns its pre-edit
  result. Both hooks fire after the `anilistUserRates` write, so a fetch
  that begins after one reads the post-edit rows, and the empty-rates
  self-fill (`fetchAndCacheRates`) fires neither. The Shikimori and AniList
  caches are independent, so switching the source back serves the other's
  cache with no refetch.
- **Snapshot:** `userData/anilist-snapshots.json`, per AniList user, created
  only by a successful fetch and deleted on logout and switch
  (`anilistSessionSteps`); see [Storage](./storage.md), *Per-provider display
  snapshots*. The Friends page's activity (#712) is a second section of the
  same file (`AniListCalendar.snapshots`), so the deletion covers both.

### Terms of use

The background details prefetch never goes beyond the user's own list, and
For You's candidates (#711) never reach `anilistAnimeDetails`: their genres
and score come inline in the recommendations read and live only in
`anilistRecommendations`. The Friends page (#712) keeps only the following
list's display fields (`anilistFriends`) and the last activity page,
refreshed when the page opens and cleared on logout; nothing crawls followed
users' lists. Copy says "Connect AniList" / "Open AniList", never "AniList"
in the app's own name. The token is in the vault and in `FORBIDDEN_FIELDS`,
and never reaches a log line: an error carries only the scrubbed response
body.

### Verify tasks still open

None of these could be run in #703 (no real AniList account, and no live
requests). Until a real-account check answers them, the code takes the
conservative default named in each:

- **The token-rejection shape for a truncated paste.** An expired or missing
  token answers HTTP 401 with `errors[0].status` 401 (the epic's probe), and a
  revoked one HTTP 400 with `errors[0] = {status: 400, message: "Invalid
  token"}` (settled below). Default: an `Invalid token` message is `auth`
  whatever its status.
- **Whether `repeat` counts a rewatch at its start.** Default:
  `ANILIST_REPEAT_SHIFT = 0`. The round-trip test runs both shifts. Evidence
  from 2026-11-28 (#764, one account): `REPEATING → COMPLETED` adds 1 to
  `repeat` on AniList's side, even with an explicit `repeat` sent, which
  reads as count-at-completion. Under shift 0 the corrective write (#765)
  puts the app's count back, so AniList's count stays equal to the app's.
- **Whether explicit `progress`/`repeat` hold against AniList's status
  rules** (#765). Live on 2026-11-28 (one account): they hold for `→
  REPEATING`, and are overridden for `REPEATING → COMPLETED`. The corrective
  write covers the second; a BAKI-shaped re-run on #764 confirms whether it
  fires in practice.
- **Whether MyAnimeList or Shikimori apply status rules on their side**
  (#765). No evidence either way. MyAnimeList's form doesn't send
  `num_watched_episodes` with a status change; Shikimori always gets all four
  fields. Neither declares `readbackFields`, so their drains don't compare.
- **Whether `Page.media` filters adult titles implicitly** for a viewer with
  `displayAdultContent: false` and unauthenticated. Default: no `isAdult`
  argument anywhere; if the probe finds a filter, the disabling argument goes
  into `ID_MAP_LOOKUP`, and the calendar query sends the token when one is
  present, with one token-less retry after a 401 (#709).
- **For You's seed batch against the query-complexity limit** (#711): 8
  seeds × 10 recommendation nodes, each with its own `relations` edges. The
  `recommendations` fixture pins the document, not its cost. Default: one
  request; an answer whose error mentions complexity splits the batch into
  two halves, sent one after the other, rather than dropping nodes or the
  relations selection. The refusal's exact message is a guess
  (`complexity-400.json`), so the split matches any `complexity` in it.

### Verify tasks settled

- **`Page.activities` honours `userId_not` next to `isFollowing: true`**
  (observed 2026-11-28 on #756's real-account check, the #754 test account,
  which follows nobody). The `FriendsActivity` selection without the argument
  answered HTTP 200 with 2 rows, both the viewer's; with `userId_not: $userId`
  bound to the viewer's id it answered HTTP 200 with 0 rows and no error. So
  `FRIENDS_ACTIVITY` keeps the argument. The client-side viewer filter and the
  second page stay as the guard, and the `[anilist] activity: page n, …` log
  line shows in the field whether the top-up ever fires.
- **The token-rejection shape for a revoked token** (observed 2026-11-27 on
  #734's real-account check): HTTP 400, `errors[0] = {status: 400, message:
  "Invalid token"}`. The classifier files it as `auth` by its message, as the
  default above assumed, and `test/fixtures/anilist/invalid-token-400.json` has
  that shape. The same check found the read that discovered the revoke
  rejecting to the renderer instead of answering from the cache; `getEntry`'s
  rethrow fixes that (#740).

## The Shared Library merge leg

#715 (T13c) binds a With metadata library's merge leg to its **owner's
tracker**: an AniList-owned library merges with AniList, a Shikimori-owned one
with Shikimori exactly as before. [Shared Library › Merge](shared-library.md#merge-584)
has the leg; this is what it takes from a tracker.

- **The runner's deps.** `SyncRunnerDeps.legs` lists each non-Shikimori
  tracker's sync instance and provider (`index.ts` passes AniList's and
  MyAnimeList's). The leg drains that instance, reads the list once through
  `provider.listEntries` (its session from `auth()`), reads the cache through
  the codec's `entryOf`, patches it through `patchCachedRate`, queues through
  `mergeQueues` into `<provider>UpdateQueue` (never `applyChange`), and listens
  to the instance's `onItemSettled` for path C, the drop counter and the merge
  mirrors (§ Merge results, mirrored on the owner's settle). Both
  AniList's and MAL's codecs move a row's only time on a local patch, so a
  pending field counts as replaced by a refresh when the cache shows another
  value. A tracker with no instance passed (only in tests now) can't be an
  owner PC's leg: its library is skipped as foreign, while a claim PC still
  merges its drive.
- **Owners** are `(provider, userId)`, compared through the owner key. A
  settle event's numeric user id becomes `{ provider, userId: String(id) }`
  before any lookup.
- **Errors** from the list read, and from anything that throws past it, go
  through the provider's `classifyError`: `auth`, `network`, `config` ("Needs
  setup", MAL) and `api` for the rest.
- **Scores** stay the app's 0–10 on both sides, so a stored score that still
  reads as the app's is never a merge change or a conflict. A lossy
  `scoreFormat` (`POINT_5`, `POINT_3`) is a change once: the list's read-back
  (an app 7 stored as 80, read as 8) wins, is applied here and reaches the
  drive, and then every side agrees.

### Downgrade to 6.x

- AniList caches get re-serialized on 6.x persists: 6.x carries the unknown
  top-level keys (`anilistUserRates`, `anilistUpdateQueue`, …) through `conf`,
  untouched.
- 6.x history shows "sent to Shikimori" for a `to` it doesn't know
  (`'anilist'`, `'mal'`), and skips a `tracker-rejected` record.
- 6.x never lists `sync-pending/<provider>-<id>.json` (its pending regex is
  `^(\d{1,15})\.json$`), never reads `sync-state/conflicts-<provider>.json`, and
  refuses the `anilist-<id>` / `mal-<id>` base parties, so it never deletes or
  rewrites any of them. A v2 library is "made by a newer version" there.

## Friends

#712 (T12) makes the Friends page and the detail page's Friends block one
merged view: Shikimori's friends plus the users the AniList account follows.
MyAnimeList's API has no friends feed. People are not de-duplicated across
trackers. The service is `services/trackers/friends.ts` (`createTrackerFriends`),
built once in `index.ts` and passed to both routers as `AppDeps.trackerFriends`.

- **Sources.** A friends source is a connected tracker (`<provider>User` set)
  whose `getFriends` row in `CAPABILITY_MATRIX` is ✅: Shikimori and AniList.
  Every one contributes, in `TRACKER_ORDER`; there is no feature key and
  `resolveFeatureSource` is never called. The sidebar item reads the same row
  through `VIEW_SOURCES.friends = ['shikimori', 'anilist']`.
- **Shikimori is unchanged.** Its three reads are today's handler bodies,
  moved into the service: the card fetch with its smotret join and the
  `shikimoriFriends` write, the activity with its snapshot rules, and the
  rates, with 6.x's payloads and throws (`null` signed out; a throw with no
  snapshot; a throw signed out), which the `tracker:*` reads catch per
  source. Their `shikimori:get-friends*` aliases went in #717. The
  background refresh is emitted twice: Shikimori's cards alone on
  `shikimori:friends-refreshed`, and `{ trackerId: 'shikimori', cards }` on
  `tracker:friends-refreshed`. `source` and the URLs are added on the way out,
  never persisted, so `shikimoriFriends` and `shikimori-snapshots.json` are
  6.x's byte for byte.
- **AniList's cards** are cache-first on `anilistFriends` (the provider's
  `{ id, nickname, avatar, titles, mean }` rows), refreshed in the background
  on each read and broadcast on `tracker:friends-refreshed`. A card has no
  presence, no `mutual` and no `watching`: those would cost one request per
  followed user against the 30/min budget.
- **Activity** is normalized to `TrackerFriendActivityEntry` and merged newest
  first by time alone. Each source keeps its own cap (Shikimori's
  `FRIENDS_ACTIVITY_TOTAL_LIMIT` 50, AniList's 50 rows, from one page or, when
  the viewer's own rows filled most of it, two), so the feed is
  the union. Every item carries an `action`, a `TrackerHistoryAction` parsed
  in main (`trackers/history-actions.ts`), and no tracker HTML (#868); the view
  words it with `lib/history-actions.ts`, and no HTML parser runs in the
  renderer (`test/renderer/no-html-sinks.test.ts`). A Shikimori item's
  `action` is its `description` through `parseShikimoriHistory`, on the way
  out: `shikimori-snapshots.json` keeps the raw row. An AniList item's
  `createdAt` (unix seconds) becomes ISO; its `action` comes from the
  activity's `status` and `progress` alone (`anilistHistoryAction`; a
  `progress` is used only when it is a number or a range like `1 - 3`), so no
  AniList-provided text reaches it. A snapshot row stored before #868 has a
  `description` and no `action`: it is served as `other` with that text until
  the next fetch replaces it. A media with no `idMal` has `malId: null` and
  links to AniList only. Both sources' MAL ids go through one
  `lookupByMalIds`; a failed lookup leaves that batch `smotretAnime: null` and
  still returns both feeds.
- **Rates on a title:** one list per source. AniList's statuses map through
  T0's status table, and a friend's score is `score(format: POINT_100) / 10`,
  never through the viewer's `scoreFormat`; 0 is unscored and hidden.
- **Failure isolation.** Each source is read on its own. A failure (a 401, a
  429, offline, Shikimori's no-snapshot or signed-out throw) is that source's
  `{ status: 'error', error }` beside the other's data. An expired session
  (`<provider>SessionExpired`) keeps the account connected: its cached cards
  and activity snapshot are served, stale, with `sessionExpired: true`.
- **Offline.** Each source's activity comes from its own snapshot (Shikimori's
  in `shikimori-snapshots.json`, AniList's in the `friendsActivity` section of
  `anilist-snapshots.json`, created only by a successful AniList fetch). The
  merged result is `stale` when any source is, with the oldest stale
  snapshot's `fetchedAt` as its stamp.
- **Ownership.** An AniList card fetch records the user it began with and
  writes `anilistFriends` (and broadcasts) only if that is still
  `anilistUser.id`. An activity fetch that outlived a switch is neither stored
  nor returned: its source reads as empty. AniList's logout
  and switch reset clears `anilistFriends` (`USER_SCOPED_STATE`) and deletes
  the whole snapshot file, calendar included; `anilistIdMap` survives.
- **AniList paging and budget.** `Page.following` 4 × 50, `Page.activities`
  up to 2 × 50 cut to 50, and `Page.mediaList` one page of 50, every one at
  `interactive` (§ AniList → Capabilities): the page costs one to four
  `Page.following` requests and one or two `Page.activities` requests (the
  second only when page 1 was mostly the viewer's), and the detail block one
  `Page.mediaList` request.

## Activity history

#864 adds the sidebar's History page: every change the user made to their list,
newest first, as the tracker itself keeps it. The service is
`services/trackers/history.ts` (`createTrackerHistory`), behind
`tracker:get-history`; the page is `ActivityHistoryView.vue`, over
`composables/use-activity-history.ts`.

- **Sources.** A connected tracker whose `getHistory` row in
  `CAPABILITY_MATRIX` is ✅: Shikimori and AniList. MyAnimeList's API has no
  history, only each title's last update, which the list page already shows, so
  a MyAnimeList-only account has no History item.
- **One tracker at a time.** The app's sync writes one action to every
  connected tracker, so each history holds its own copy, at another time and in
  other steps. The page never merges them: it shows the primary when it is a
  source, else the first source in `TRACKER_ORDER`, and a picker switches with
  two. What the app does on this PC isn't added: it comes back through the
  tracker's own history.
- **Typed actions.** Main turns each row into a `TrackerHistoryAction`
  (`trackers/history-actions.ts`), and `lib/history-actions.ts` is the only
  place that words one, for this page and the Friends feed (#868). Shikimori
  sends localized HTML, matched against its own templates; an unknown one is
  `other`, its text without the markup, and is logged once per wording.
  AniList's `status` and `progress` go through the same rules as the Friends
  feed's (§ Friends), and no text of AniList's is used.
- **Paging.** Shikimori answers 101 rows for a page of 100 when there is a next
  one; the count is taken before rows without a title are dropped. AniList
  pages by 50, and the adult filter can empty a page that has more after it, so
  paging goes on. The app reads up to `MAX_HISTORY_PAGES` (30), then links to
  the tracker's own page.
- **Page 1 is the truth for its span.** Shikimori edits rows in place, under
  the same `id`: it folds another episode of the title into the row for six
  hours, turns a completion and a score into one row, and deletes a removed
  title's last rows. So a fresh page 1 replaces rows by `id`, moves them, and
  drops the loaded ones it no longer has. It joins the loaded rows only at its
  last row, if that one was loaded and hasn't been edited: an old row an edit
  moved up proves nothing about the rows below page 1. Otherwise there may be a
  gap, and paging starts over. Later pages join by `id`, the newer read
  winning.
- **Order.** Shikimori sorts by a row's last edit but sends only when it was
  created, so the page sorts by `createdAt`, then `id`, before it groups by
  local day. The time shown is when the row was first created.
- **When it reads.** Only while the page is on screen, though it is mounted
  from launch: at the first open, for another account or tracker, on Refresh,
  on coming back after two minutes, and back online after a snapshot. Near the
  end of the list it reads the next page, at most three in a row without a
  scroll; "Load more" is always there. One request per page, plus one smotret
  lookup, whose failure costs only the in-app links.
- **Snapshot and failures.** Page 1 is the `history` section of the provider's
  snapshot file (§ Offline snapshots), written only once the page is opened.
  Offline or after a failed read it is served with `stale: true` and `hasMore:
  false`: what follows a snapshot is unknown, so the page shows neither the
  next page nor an end. A failed read is a `status: 'error'` in the result,
  never a throw. Later pages are never kept.
- **Recently added** has the `added` rows and the ones moved to Planned
  (AniList has no "added"), each title once, by MAL id or else its page, with
  its status on that tracker now. The status waits for that tracker's rates,
  and is left out for a title without a MAL id.

## Statuses and scores

**The canonical vocabulary is Shikimori's six statuses**: `RateValues.status`
(`ShikiUserRateStatus`, `lib/shikimori-rate.ts`) *is* it, and every tracker maps
to and from it (`src/main/trackers/scores.ts`):

| App | AniList | MyAnimeList |
|---|---|---|
| `planned` | `PLANNING` | `plan_to_watch` |
| `watching` | `CURRENT` | `watching` |
| `rewatching` | `REPEATING` | `watching` with `is_rewatching=true` |
| `completed` | `COMPLETED` | `completed` |
| `on_hold` | `PAUSED` | `on_hold` |
| `dropped` | `DROPPED` | `dropped` |

The drain's drift ranking, `STATUS_ORDER`, lives beside `RateValues` in
`lib/shikimori-rate.ts`.

**The app score is an integer 0–10.** AniList's `scoreRaw` is always the
100-point scale whatever the user's `scoreFormat` (`POINT_100`,
`POINT_10_DECIMAL`, `POINT_10`, `POINT_5`, `POINT_3`):

- the app writes `scoreRaw` as `appScore * 10`, and reads a raw score as the
  nearest app score, except that a positive raw never reads as 0 ("no score"):
  a `POINT_100` 1–4 reads as 1, and clearing it writes 0;
- **rounding is never a change**: `anilistScoreUnchanged(appScore, storedRaw,
  format)` is true when the stored raw still reads as that app score (a
  `POINT_100` 85 read as 9 and left at 9), or when writing the app score would
  land on the same value in the user's format (a `POINT_5` user at 4 stars and
  an app 7). A clear to 0, or a set from 0, is always a change, even where the
  format would round a stale low raw to 0. Otherwise the stored raw is kept
  (`anilistRawToStore`), so it is never part of `changedFields` and never a
  reconcile diff.

### The difference rule

`src/main/trackers/rate-diff.ts` (#705) is the one "which fields of this pair
differ?" helper: `rateDiff(source, target, scoreFormat)` over two
`{ trackerId, values }` projections in app values. `tracker:get-rate`'s
`differs` and "Copy from primary" call it ([The IPC surface](#the-ipc-surface)),
and T10's diff engine (#708) imports it, so the chip, the copy and the
reconcile review never disagree. It lives in main, not `src/shared/`, because
it imports `trackers/scores.ts`, and the AniList user's `scoreFormat` (cached
with `anilistUser`, read through `storedAnilistScoreFormat`) never leaves main.

- **Rounding is not a difference.** Each side's projection is already the app
  score its raw score reads as (a `POINT_100` 84 is 8), and equal app scores
  are equal.
- **A score at the AniList user's scale step is not a difference.** On a lossy
  scale the drain adopts the read-back (see [Statuses, scores and lossy
  scales](#statuses-scores-and-lossy-scales)), so the AniList side also
  equals the other side's score taken to that step (`anilistStepScore`: the
  app score written, quantized to the format and read back), in either
  direction: a `POINT_5` 8 or a `POINT_3` 9 against the app's 7. Without an
  AniList side there is no step rule. When another field differs, the copy's
  writer compares values field by field, so a step-only score rides along;
  writing it lands on the stored step, a server-side no-op.
- **`rewatches` is compared as-is.** The T6/T7 adapters normalize it to the
  app's count-at-start on every read and write, so the helper takes no
  provider semantics.
- **One-sided pairs.** A missing target row (cached and queued) differs in
  every field, so a `planned`/0/0/0 primary is still created; a missing
  source row differs in none, since copying "nothing" would be a delete.

## MyAnimeList

#702 (T6) adds MyAnimeList as a provider, under `src/main/trackers/mal/`:
`client.ts` (every request), `auth.ts` (sign-in and tokens), `provider.ts`
(the `TrackerProvider`, its codec and capabilities), `classify.ts`,
`events.ts` (the broadcasts), `setup.ts` (the card's Test) and `index.ts`
(`createMalTracker`, the construction `index.ts` and the tests share). The app
ships no MAL credentials (MAL's API agreement §2(a)): each user registers their
own app, and `myanimelistClientConfig` holds its client ID in plain text.

### Requests

- **Two hosts, two overrides.** REST is `api.myanimelist.net/v2`
  (`malApiBase()`, `ANIME_DL_MAL_API_BASE`), the authorize and token endpoints
  `myanimelist.net/v1/oauth2` (`malOauthBase()`, `ANIME_DL_MAL_OAUTH_BASE`).
  Packaged builds ignore both, like the other API base overrides.
- **One client.** Every MAL request goes through `client.ts`, so through
  `fetchWithTimeout` (offline refusal, timeouts, the network observer) and one
  limiter: request starts at least 1 s apart, and on a transient answer (429,
  5xx, a 403 "DoS detected") an exponential backoff from 2 s, at most 3
  retries and 60 s, which every later request waits out too. MAL sends no
  rate-limit headers. The drain's own item delay applies on top. Bodies are
  `x-www-form-urlencoded`.
- **Headers.** User calls send `Authorization: Bearer <token>`. The public
  reads by id (`getRelated`, `getRecommendations`, `getDetails`) and the card's
  Test send `X-MAL-CLIENT-ID` and no token.

### Sign-in

PKCE `plain` (MAL's only method) over a loopback redirect, inside
`auth-session.ts`'s state machine ([above](#accounts-and-sign-in)):

- **The verifier** is 96 random bytes in base64url, exactly 128 characters of
  RFC 7636's unreserved set, and the challenge *is* the verifier. A random
  `state` is checked on the callback and on a paste.
- **The fixed port is 41753 (`MAL_LOOPBACK_PORT`). Never change it.** Every
  user registers `http://localhost:41753/callback` as the one redirect URL of
  their MAL app, and MAL matches `redirect_uri` exactly, so a new value would
  silently break every existing registration. A test pins it. Unpackaged,
  `ANIME_DL_MAL_LOOPBACK_PORT` overrides it (tests pass `0`), and the authorize
  URL is built after the bind, with the port the loopback got.
- **The loopback** binds `127.0.0.1` and `::1` before the browser opens; only
  `EADDRNOTAVAIL` / `EAFNOSUPPORT` on `::1` are skipped, and any other bind
  failure is `port-busy`, which never opens the browser (the card offers Open
  anyway, Copy link and the paste field). It answers `GET /callback` only
  (any other path or method is a 404), every answer carries
  `Connection: close`, and teardown calls `closeAllConnections()` as well as
  `close()`, so no kept-alive browser socket outlives the attempt. A waiting
  attempt is dropped after 10 minutes (`MAL_AUTH_TIMEOUT_MS`), and `BEGIN`
  resolves `error` saying so.
- **The paste** takes only the full redirect URL, so `state` can be checked;
  a bare code is refused.
- **The exchange** posts `authorization_code` with the code, the verifier and
  the attempt's `redirect_uri`, and `client_secret` only when the user saved
  one (never empty). A failed exchange (a reused code's `invalid_grant`
  included) is an attempt `error`: it never sets `myanimelistSessionExpired`
  or touches stored credentials. Then `GET /users/@me` gives the
  `TrackerUser` (`{ id, nickname: name, avatar: picture }`).
- **Credentials** in the vault: `{ access_token, refresh_token, expires_in,
  obtainedAt }`, `obtainedAt` stamped locally (MAL's token response has no
  `created_at`). An attempt lives in memory only: a restart means Connect again.

### The session and the four refresh rules

`auth()` returns `MalSession` `{ token, userId, generation }`. It reads
`myanimelistUser` and the lifecycle's MAL generation before its first await,
so `userId` is the owner the drain read; with no user it throws `Not logged
in to MyAnimeList`. Every data member takes the session first and sends
`session.token`; none re-reads the user or the credentials, except rule 1's
one retry. A login or logout landing during the vault read throws
`MalSessionChangedError` (`network`: the drain sees the owner change or tries
again next tick).

1. **A 401 retries once.** A refresh revokes the old token, so on a 401 a data
   member reads the stored token: if it differs from the one it sent, it
   retries with that; otherwise it joins one single-flight refresh and retries
   with its token. Only while the session's `generation` is still current:
   after a logout or a switch the 401 is thrown as is (`auth`) and the drain's
   owner guard ends the run, so A's item never goes out with B's token.
2. **Refresh past half-life:** `now ≥ obtainedAt + expires_in × 1000 / 2`, not
   at expiry (the refresh token's month and the observed ~28-day
   `expires_in` are too close for a lazy refresh).
3. **`obtainedAt` is the clock at store time.**
4. **`invalid_client` on refresh is setup, not expiry.** It is thrown as is,
   classifies `config`, and the token step sets "Needs setup"; the credentials
   and the expired flag stay. **`invalid_grant`** is the expiry: the
   credentials are cleared, `myanimelistSessionExpired` set, the user and the
   queue kept, then the sync status and `notifyAccountsChanged()` go out
   (`createMalTracker`'s `onSessionExpired`), and the refresh throws
   `MalSessionGoneError` (`isSessionGone`: the timer stops).

**The logout race.** The refresh captures the generation when it starts, and
stores the new tokens through the vault's conditional write
(`write(key, value, { if: () => generation unchanged })`), whose guard runs in
the same synchronous step as the commit, after the encrypt. A logout (or a
logout and a login) during the encrypt wins. The single-flight promise is held
until that store lands, so a caller arriving between the POST and the store
joins it instead of re-posting the rotated refresh token. An `invalid_grant`
clears the credentials only while the generation is unchanged too.

### The list

- **Reads.** `listEntries` reads `/users/@me/animelist` with the
  `list_status{…}` fields named (`num_times_rewatched` reportedly only comes
  back when named), `num_episodes,status,media_type,main_picture`,
  `limit=1000` (the maximum) and `nsfw=true`, following `paging.next`; a next
  link off the configured base is rebuilt from its `offset`, so a stubbed run
  never leaves the stub. A status filter is applied locally. `getEntry` reads
  `/anime/{id}?fields=my_list_status{…},num_episodes,status&nsfw=true`; no
  `my_list_status` is `null` (not on the list: the drain's create branch).
  `readEntry` is that same request returning `{ entry, numEpisodes }`, the
  title's total kept beside the entry (0 read as `null`), also for a title off
  the list; `getEntry` is its `entry` (#744).
  `nsfw=true` on every list and title read, so a gray or black title never
  looks "not on list". Shikimori's list read hides nothing either (#866).
- **Normalization.** `malId` and `remoteId` are the node id (MAL needs no id
  map); `updatedAt` is `list_status.updated_at` in ms; `anime` is `title`,
  `poster` (`main_picture.large`, else `medium`: absolute URLs), `kind`
  (`media_type`), `episodes` (`num_episodes`, 0 read as `null`, MAL's
  "unknown"), `episodesAired` (`num_episodes` when `finished_airing`, else
  `null`: MAL has no aired count for an airing title) and `status`.
  `smotretAnime` is the `lookupByMalIds` join (a smotret failure leaves the
  uncached titles `null`, see the normalized fields above). `native` is the
  `data[]` element as read, `{ node, list_status }`.
- **The cache.** `myanimelistUserRates` rows are `native` plus its
  `smotretAnime` (`malRateCache.fromEntries`); a patch writes the values back
  in MAL's own form (`status` + `is_rewatching`, `num_episodes_watched`,
  `score`, `num_times_rewatched`). `entryOf` gives the `tracker:*` payload.
- **Writes.** `upsertEntry` PATCHes `/anime/{id}/my_list_status` (the same
  call creates a missing entry) with `changedFields` only: `episodes` →
  `num_watched_episodes` (the write key; the read key is
  `num_episodes_watched`), `status` → `status` + `is_rewatching` (and
  `num_times_rewatched`, below), `score` → `score` (MAL's 0–10 integers are
  the app's), `rewatches` → `num_times_rewatched`. No changed field makes no
  request. `deleteEntry` DELETEs it; a 404 is already gone.

| Canonical | MAL read | MAL write |
|---|---|---|
| `planned` | `plan_to_watch` | `status=plan_to_watch&is_rewatching=false` |
| `watching` | `watching` | `status=watching&is_rewatching=false` |
| `rewatching` | any status with `is_rewatching=true` | `status=watching&is_rewatching=true` |
| `completed` | `completed` | `status=completed&is_rewatching=false` |
| `on_hold` | `on_hold` | `status=on_hold&is_rewatching=false` |
| `dropped` | `dropped` | `status=dropped&is_rewatching=false` |

**The rewatch shift (`MAL_REWATCH_SHIFT = 1`).** The app counts a rewatch when
it starts (`nextWatchedRate`); MAL, by community reports, counts one when it is
completed. So on a `rewatching` entry a read adds one (`app = native + 1`) and
a write takes one off (`native = max(0, app − 1)`), keyed on the canonical
status after the write; other statuses pass through. A status write entering
or leaving `rewatching` moves MAL's count even when the app's `rewatches`
doesn't change, so every status write also sends `num_times_rewatched`, as
part of the one changed field. **Not verified against a real account** (see
the verify list below); if MAL counts at the start, the shift becomes 0 and
the translation the identity.

**Capabilities.** `getRelated(ref)` reads the title's own `media_type` and
`start_date` beside its raw `related_anime` (T11c's walk calls it per node);
`getRecommendations(seeds)` reads each seed's `recommendations` and
`related_anime` (#711), one request at a time; `getAiringRanking(limit)` reads
`GET /anime/ranking?ranking_type=airing` with `genres,mean,media_type,
main_picture` (#711);
`getDetails(malId)` reads synopsis, genres and the rest on demand and writes
`myanimelistAnimeDetails[malId] = { details, fetchedAt }` (the shape of
`shikimoriAnimeDetails`), keeping the 300 most recently fetched titles
(`MAL_DETAILS_CACHE_MAX`): every write rewrites the store file, so the cache
is capped, and the oldest fetch is evicted first. In T11a's details read
(#706), `cachedDetails(malId)` normalizes that entry to `TrackerDetails`
(synopsis, genre names, the airing status in Shikimori's words, the total,
the aired count when finished, `media_type`, `mean` as `communityScore`);
a `tracker:get-details` miss kicks `requestPrefetch(malId)`, which fetches
only a title on the user's list (the API agreement isn't settled for caching
beyond it) and joins a fetch for that title already in flight; each write is
broadcast on `tracker:details-updated` (`sync.broadcastDetails`). `fetchedAt`
also decides staleness (#744): `detailsStale(malId)` is true for an entry
with no `fetchedAt` or once `Date.now() - fetchedAt >= DETAILS_STALE_MS` (7
days, the window AniList's walk uses), and false on a miss, so a
`tracker:get-details` on a stale entry answers it and kicks the same
`requestPrefetch`. Offline nothing is fetched. A title off the list keeps its
stale entry, by design: `requestPrefetch` refuses it. `createMalTracker` passes
`detailsUpdatedChannel` and `prefetchDetails`, and no `onRatesRefreshed`.
T11c and T11d consume the relations and recommendations reads; besides the
details-miss trigger, only T11d's For You enrichment calls `getDetails`, for
at most 25 candidates per build ([For You](#for-you-711)). No
`getAiringInfo` or `getCalendar` (MAL has a total and a status only, so it is
never the `airing` source and MAL-only users get no auto-download) and no
friends.

### The sync instance and the primary

- **One instance** (`createTrackerSyncService` with `MYANIMELIST_KEYS`) in
  the fan-out beside Shikimori's. Its broadcasts are `tracker:*` only, with
  `trackerId: 'mal'` (`events.ts` reshapes the instance's payloads: the rate
  rows through `entryOf`, the status with `needsSetup`, the queue with
  `queuedAfter`). The emit order holds: rate, then queue.
- **"Needs setup"** is set by a `config` result (item step or token step) and
  by a missing client ID (the accounts state reads that from the config). No
  drain runs while it is set. `tracker:set-client-config` clears it after a
  save and `tracker:test-client-config` on `{ ok: true }`, through
  `clearNeedsSetup()`, which kicks one drain. Each transition broadcasts the
  sync status and `notifyAccountsChanged()` (`onNeedsSetupChanged`).
- **The primary branch** (`services/trackers/mal-primary.ts`, set by
  `registerPrimary` with `setPrimaryWriter('mal', …)`), shaped after
  Shikimori's: a user change to MAL as the primary (update-rate, the player's
  mark-watched) is sent live with one session (the live entry, then
  `upsertEntry` with the fields that differ from it), stamps the clock and
  patches the cache; a title new to the list refreshes the list in the
  background. A failure the queue would survive (any class whose policy keeps
  the entry: `network`, `auth`, `rate-limit`, `server`, `config`) queues the
  whole rate against the cached row instead, parked for its owner after a
  switch; an `item` failure throws. A change that reaches `completed` runs the
  cleanup prompt with the MAL row's own `smotretAnime`. The body of #702 named
  no primary writer; it was added because without one a MAL-only user's
  update-rate and mark-watched throw `MyAnimeList has no primary write path`.
- **A mark past the total** (#744). MAL stores at most `num_episodes` and
  answers the PATCH anyway, so mark-watched clamps its episode before
  `nextWatchedRate`, before the send and before the queue: past a known total
  it marks the total, so at the total it is a no-op (`null`, no PATCH, nothing
  reaches a mirror), and on a `completed` title it is a no-op too, with no
  rewatch (a mark at exactly the total still starts one, as before). The total
  is `readEntry`'s `numEpisodes` online (a title off the list included) and
  the cached row's `node.num_episodes` offline; with no row, or MAL's 0, there
  is no clamp. MAL-local: mirrors compute their own value from the user's
  episode, and update-rate isn't clamped.

### The MAL card

`MalConnectForm.vue`, the MAL body of a `TrackerAccountCard`, shown while
`TrackerAccountsState.newTrackerCardsEnabled` is true:
`newTrackerCardsEnabled(app.isPackaged)` (`trackers/flags.ts`), on in every
build since 7.0.0 (the same flag as AniList's card). Main refuses
`tracker:begin-auth` and `tracker:complete-auth` for MAL while it is off, with
no bind and no browser. The body:

1. The setup steps, expanded until a client ID is saved and again on "Needs
   setup": a link to `myanimelist.net/apiconfig/create` and a copy button per
   value (App Name `anime-dl personal sync`, App Type **other**, a 50–500
   character description, **exactly one** redirect URL line,
   `http://localhost:<port>/callback` with main's port from
   `tracker:get-client-config`'s `redirectUri`, the repo as homepage,
   non-commercial, hobbyist), then "Return to list → Edit" for the Client ID. It
   says to reuse an existing client ID (MAL allows 5 per account).
2. The Client ID (plain, `tracker:set-client-config`) and an optional secret:
   a password field with no reveal, write-only (the renderer only ever sees
   `hasSecret`: "A secret is saved", Remove).
3. Test (`tracker:test-client-config`): "Client ID works", the `config`
   message, or the network message.
4. Connect, disabled until a client ID is saved; then "Waiting for
   MyAnimeList in your browser…" with Cancel and the paste field, or on
   `port-busy` the warning naming the port, Open anyway (the only place the
   authorize URL is opened from) and Copy link. Leaving the tab doesn't cancel.

The card shows its body while "Needs setup" too, so a connected account can fix
its client ID. #701 (T5b)'s second-tracker gate is the generic card's, not
the MAL body's (§ The second-tracker flag).

### Verify list (open)

Nothing below was verified: there was no real MAL account, and
`myanimelist.net` reset the connection when the API agreement was fetched. The
fixtures are written from documented and community-reported shapes
([Testing](./testing.md)). Each item stays open until a manual run with a
self-registered client captures it:

- the real `expires_in` and refresh-token lifetime (the half-life rule assumes
  the ~28-day sample);
- the refresh error bodies (`invalid_grant`, `invalid_client`), the 400
  "Invalid client id" and 403 bodies;
- PATCH vs PUT on `my_list_status` (PATCH, per the docs);
- whether `num_times_rewatched` counts at the start or at completion (the
  shift above assumes completion) and which status a rewatch reads as;
- whether the list hides gray/black titles without `nsfw=true`;
- whether a `recommendations` node carries `genres` and `mean` through a
  nested field selection (T6's fixtures have neither, so For You enriches
  through `getDetails`, #711);
- the API agreement: attribution, caching candidate details (#711), and
  whether §4(b) and §4(f) fall on each user as the registrant (a legal call,
  not made here);
- that a `localhost` redirect registers and a second redirect line errors.

## Store keys, key maps and the credential vault

#690 (T1) adds the AniList and MyAnimeList store keys, every one at its
default, with no migration: conf merges the defaults under an existing
`config.json`, so the first start adds them and a downgrade to 6.x carries them
forward untouched. Shikimori's keys don't change. [Settings](settings.md) lists
each key with its type, default and owner.

- **Key maps.** `src/main/trackers/keys.ts` exports `SHIKIMORI_KEYS`,
  `ANILIST_KEYS` and `MYANIMELIST_KEYS`: credentials, user, session-expired
  flag, rate cache, queue, parked queues and details, plus AniList's id map and
  MAL's client config. #691 (T2a)'s `createTrackerSyncService(provider, keys,
  deps)` takes one of them. MAL's keys are `myanimelist*`, never `mal*`,
  because `malIdMap` already means "a cache keyed by MAL id".
- **Rate clocks.** `rateClockKey(tracker, userId, malId)`
  (`src/main/store/sync-meta.ts`) builds the `syncMeta.rates` key, and
  `stampRateClocks` takes it. Shikimori keeps `<userId>:<malId>`, so its stamps
  and its two readers (`projectRate` and the sync runner's pending overlay) see
  exactly the 6.x bytes; AniList and MAL use `<provider>:<userId>:<malId>`.
- **The credential vault** (`src/main/trackers/credential-vault.ts`) holds
  `anilistCredentials`, `myanimelistCredentials` and `myanimelistClientSecret`
  as `{ v: 1, enc, data }` blobs, encrypted with `safeStorage` or, with no
  keyring, in plain text with a warning. It is lazy, never touched for a
  Shikimori-only user, and a blob it can't decrypt reads as `locked` until the
  user signs in again or disconnects. [Storage](storage.md#tracker-credential-vault-690)
  has the full contract: the encrypt/commit split, the conditional write, the
  guarded write-back and the plain upgrade.
- **Guards.** `set-setting` refuses the vault keys, `myanimelistClientConfig`,
  `trackerPrimary`, `trackerMirror` and `trackerFeatureSource`, and
  `get-setting` refuses the vault keys, both by the key's first path segment.
  A Shared Library export never carries the vault keys or the client config
  (`FORBIDDEN_FIELDS`).

## Moved from the Shikimori page (#717)

The sections below were written for Shikimori, the app's first tracker, and
lived in [Shikimori](./shikimori.md) until #717. Their rules are the generic
sync service's, the account lifecycle's and the views', so they apply to
every tracker's instance; the names are Shikimori's store keys and channels.
[The store keys](#store-keys-key-maps-and-the-credential-vault) section has
AniList's and MyAnimeList's counterparts.

### The offline update queue

A write to the primary (`tracker:update-rate`; Shikimori's primary branch is `services/trackers/shikimori-primary.ts`) distinguishes transport-level failures (fetch threw `TypeError` / `AbortError`) from HTTP errors (wrapped as `ShikiApiError`). HTTP errors propagate to the renderer as before. Transport failures are intercepted: the previous cached state is recorded as `before`, the requested change as `after`, and a `QueuedShikimoriUpdate` (`{ malId, rateId, before, after, queuedAt, firstServerErrorAt?, lastServerErrorAt? }`; the two optional fields are the drain's 5xx clock, below, and an entry without them has seen no 5xx) is appended to `shikimoriUpdateQueue` in electron-store. The cached rate entry is then updated in place with the requested values so the UI reflects the change, and `tracker:rate-updated` + `tracker:offline-queue-changed` are broadcast. The reply is the queued values, so callers don't need an offline branch. `PlayerView`'s auto-tracker goes through `tracker:mark-episode-watched` instead, which shares this queue path (the `queueRate` helper) and also queues a title with no cached entry, where `tracker:update-rate` rethrows (#565; see [Watch Progress](./watch-progress.md)). `AnimeDetailView` shows a "Working offline — N changes queued" chip while the queue is non-empty; it flips to a blue "Syncing…" variant with a spinner while the sync worker drains. The chip hydrates from `tracker:get-offline-queue-length` + `tracker:get-sync-status` on mount. On logout the timer stops and the live queue is either kept for its owner or discarded, as the user chooses (below).

### Unsynced changes on logout and account switch

The rules below run in the tracker-generic account lifecycle (`src/main/trackers/lifecycle.ts`, #695), keyed by each tracker's own store keys, so AniList and MyAnimeList follow them too; `shikimori:exchange-code` and `tracker:logout` run it. [Accounts and sign-in](#accounts-and-sign-in) has the generic form.

The live `shikimoriUpdateQueue` only ever holds entries owned by the current `shikimoriUser.id` (#588). Changes kept for anyone else wait in `shikimoriParkedQueues` (`Record<ownerId, { nickname, entries, parkedAt }>`), which the drain never reads. Entries are moved as whole objects, never rebuilt, so every field on them survives park and restore. The pure helpers (`mergeQueues`, `parkEntries`, `takeParked`, `dropFromParked`) live in `src/main/lib/shikimori-queue.ts`; `mergeQueues` stable-sorts by `queuedAt`, because `consolidateQueue` takes the last entry's `after`.

- **Logout** takes `{ pending: 'keep' | 'discard' }`; a missing argument means `keep`. Keep parks the live queue under the user's id, Discard drops it. Settings → Trackers asks first when the queue is non-empty (`TrackerPendingDialog.vue`: Keep / Discard / Cancel); with nothing pending, Disconnect works as before.
- **Exchange-code** parks the live queue under the previous user on a switch (see [Shikimori › Session expiry](./shikimori.md#session-expiry-244): "A Reconnect into a different account is a switch"). With no stored user and a non-empty live queue, the entries go to the reserved `'unknown'` bucket, which is never restored automatically. It then always restores the bucket for the user who signed in (`takeParked(user.id)` merged into the live queue), broadcasts the new live length, and when the user changed or a bucket was restored, calls `refreshShikimoriRatesInBackground()` so open views get `tracker:rates-refreshed`. The switch prompt in Trackers has no Cancel: main has already parked the changes, so closing it means Keep.
- **Replay keeps the drift policy.** Restored entries keep their original `before`, so the drain decides per item as after any long offline spell. Refreshing `before` at restore would make every stale edit "match" and overwrite changes made on shikimori.one since.
- **Writers carry their owner.** The panel's edit and the player's mark read the user (and the cached rate they would queue against) before their network await, and pass that owner to `queueRate`. If the user changed during the await, the entry is parked for its owner, and the optimistic cache patch and `tracker:rate-updated` broadcast are skipped, since the cache now belongs to someone else.
- **Results for the previous account never reach the new cache.** Each network result is written only if `shikimoriUser` still has the id it was fetched for:
  - `fetchAndCacheShikimoriRates` returns `null` instead of writing the list, so a slow background refresh of A's list skips its `tracker:rates-refreshed` broadcast, and `tracker:get-rates` serves the current cache.
    - **The rate refresh lives in the sync service (#592).** `fetchAndCacheShikimoriRates` delegates to `shikimoriSyncService.fetchAndCacheRates({ status?, keepQueued? })`. `refreshRates({ keepQueued })` is the wholesale refresh with its side effects together: `invalidateCalendarCache()`, `invalidateRecommendations()` and the `tracker:rates-refreshed` broadcast. The background refresh calls it with `keepQueued: false` and then keeps its own drain, details prefetch and auto-download tick. Prepare for offline drains first (`drainNow()`) and then calls it with `keepQueued: true`: every MAL id with a live `shikimoriUpdateQueue` entry *when the store is written* (so an edit queued while the request was in flight counts too) keeps its cached entry, including an id the server didn't return, and only the other ids take the server's value. A partial drain (a network error mid-queue, or a 401/403) therefore can't lose the edits still queued.
  - `sendRate` returns the written rate without patching the cache.
  - The drain's `reconcileCacheFromRate` skips an item that was in flight across the switch.
- **The drain guards the owner.** `syncShikimoriQueue` re-reads `shikimoriUser` before each item, and once more after the last one, and stops when its id is no longer the one the drain started with. A failed token refresh for the previous owner counts the same way, so it neither records `lastSyncError` nor stops the new owner's timer. So does an error on the item that was in flight across the switch: its 401/403, 429 or 5xx message is the previous account's and is not written to `lastSyncError` (#599 review). That stop leaves `lastSyncError` / `lastSyncAt` alone and re-kicks the drain once, because a restore that landed meanwhile kicked a drain that returned at `syncInProgress`. `dropConsumedEntries(ownerId, …)` filters the live queue when the owner is still current and the owner's parked bucket otherwise, never creating a bucket, and always broadcasts the live length.
- **An in-flight item still lands after Discard.** The write was already sent with the old owner's token before the user chose; removing it from a bucket that no longer exists is a no-op.
- Settings → Trackers lists each parked owner other than the signed-in one ("‹nickname›: N unsynced changes kept…", or the unknown-account wording) with a Discard button, via `tracker:get-parked-queues` and `tracker:discard-parked-queue` (#700; the bucket `ownerId` is a string there). Main also changes buckets on its own (a late edit parked for its owner, the drain consuming a parked entry) and broadcasts `tracker:offline-queue-changed` with the live length for both, so the card reloads its rows on it. The sidebar chip and the expired card's pending count still count only the live queue.

**The writer moved (#692).** Shikimori's writes are calls to the fan-out writer's `applyChange(malId, change, { target, cause: 'user' })` ([The fan-out writer](#the-fan-out-writer)). 6.x's handler bodies, `sendRate` and `queueRate` moved verbatim to `src/main/services/trackers/shikimori-primary.ts`, Shikimori's primary branch, which the router builds with its own `refreshShikimoriRatesInBackground` and recommendations invalidation injected, plus the two channels. For a Shikimori-only user every write, clock, prompt and stored value is unchanged: with no second tracker connected the fan-out has nothing to mirror to.

**Rate clocks (#572).** Both rate writers reach Shikimori through two funnels, `sendRate` (online) and `queueRate` (queued), and each funnel takes a `stamp: boolean`. With `stamp: true`, which the panel's edit and the player's mark always pass, the funnel calls `stampRateClocks` (`src/main/store/sync-meta.ts`), which writes `syncMeta.rates["<ownerId>:<malId>"][field] = { value, at, origin }` for each of `episodes` / `status` / `score` / `rewatches` whose `after` differs from the funnel's `before` (`sendRate`: the live rate, or the empty `planned` rate when there is none; `queueRate`: `basis.before`, including the no-cache-entry case). A rewatch flip therefore stamps `episodes`, `status` and `rewatches` but not `score`. Both funnels key the clock by the user the handler captured with its request (`sendRate`'s `userId`, `queueRate`'s `owner.id`), never by the store's `shikimoriUser` at stamp time, so an account switch during the request's awaits cannot move the clock to the new account. `queueRate` stamps before it decides between the live queue and parking the entry for that owner (#588), so a parked edit carries its owner's clock too. A discarded edit's clock is left behind but inert: the merge projection uses a rate clock only while it records the value the cache, queue and S9 overlay show, and rules 4–7 never decide on `at` (see [Watch Progress](./watch-progress.md#the-syncdoc-and-the-merge-field-table-572)). `register` returns `{ sendRate, queueRate }` for a caller that writes with `stamp: false` and supplies its own clock. The Shared Library merge (#584) doesn't use them: it queues its own field-scoped entries (below) and keeps its values in `sync-pending/`. `syncMeta` is not a tracker cache: logout leaves it alone.

### The sync worker

When the queue is non-empty, a background worker (`syncShikimoriQueue`) drains it back to Shikimori. Since #691 the worker is the Shikimori instance of the generic tracker sync service (`src/main/services/trackers/sync.ts`, [The sync service](#the-sync-service)), built by `createShikimoriSyncService` with Shikimori's provider and store keys; the details prefetch, the calendar and friends-activity snapshots and the recommendations cache stay in `services/shikimori-sync`, which wires the instance's `onRateUpdated` / `onRatesRefreshed` hooks to their invalidations. Trigger cadence is outcome-based — same philosophy as the offline intercept classifier: rather than trusting `navigator.onLine` / `net.isOnline()`, we try the drain and let the fetch result tell us whether we're really online. The worker fires on a 60s timer (started only while the queue is non-empty), on boot if the queue is non-empty, after any successful online `tracker:update-rate` or `fetchAndCacheShikimoriRates`, and on demand via `tracker:trigger-sync` ("Retry now" button).

**Offline (#567).** While the `OfflineService` reports offline — Work offline, or every probe host failing (smotret and the primary's origin, `probeUrlsFor` in `lib/api-bases.ts`, #717) — the drain returns before touching the network, so the 60 s timer ticks do nothing, and edits keep queueing: `fetchWithTimeout` refuses with an `OfflineError` that `isNetworkError` classifies. A refused token refresh is rethrown untouched, so it never expires the session. The online edge runs the drain once, through the same `syncShikimoriQueue`: it drains the signed-in user's live queue only, and parked queues stay parked (#588). A 429 during it stops the drain and keeps the queue, and a 5xx keeps that item and moves on, as any drain does (#600, #602). The details prefetch and `refreshShikimoriRatesInBackground` are gated the same way, and the prefetch runs 10 s after the online edge. A tracker that isn't the primary being down never takes the app offline: its own drain stops on the network error and the others keep draining (`e2e/two-trackers.spec.ts`).

Before hitting the API, queued entries are consolidated per `malId` (first `before` + last `after`), so repeated offline bumps on the same anime produce a single PATCH. For each consolidated item the worker calls `getUserRate` to read current server state, then:

- **Server state matches `before`** — no drift; apply `after` via `updateUserRate`.
- **Server state drifted** — apply progress rule: only override if `after.episodes > current.episodes` AND the current status is not more advanced than `after.status` (ordering: `planned < watching/rewatching < on_hold/dropped < completed`). Otherwise reconcile local cache to the server's value and drop the queue item — the user's offline intent has been superseded by a more recent server-side decision.
- **Server returned no rate (deleted)** — recreate with `after` via `createUserRate`.

The drift check compares `episodes`, `status`, `score` and `rewatches` (`rewatches` since #584; an old entry with no `before.rewatches` means 0).

**Field-scoped merge entries (#584).** `QueuedShikimoriUpdate` has three optional fields: `fields` (the fields a Shared Library merge entry means to change), `resolvedFields` (S10 #585's explicit resolutions) and `origin: { kind: 'sync-merge', provenance: { [field]: { libraryId } | { resolution, libraryIds } } }`. On drift a scoped entry is decided per field: `after[f]` where the server still has `before[f]`, the server's value where it moved, and the server's value for every field outside `fields`, so a server change made between the merge's read and the drain is never overwritten. `resolvedFields` always write `after[f]`; every other field follows the scoped rule, or today's whole-rate policy for an unscoped (user) entry. `consolidateQueue` keeps the first `before`, unions `resolvedFields`, unions `fields` while every entry is scoped (one unscoped entry makes the item unscoped), and keeps provenance per field. Since #692 a later entry with no provenance for a field that changes that field's value clears its provenance on a via-free item, so a user edit over a merge value no longer counts toward the library's `drops`; an entry carrying `via` (written only once a second tracker is connected) forms its own item ([Consolidation and the drop match](#consolidation-and-the-drop-match)). `stripProvenance(entries, libraryId)` removes a forgotten library's fields from the live queue and the parked buckets. S0b parks and restores these entries verbatim.

**`onItemSettled(listener) → unsubscribe`** (multi-listener) reports every consumed item: `{ ownerId, malId, consumedQueuedAts, outcome: 'applied' | 'created' | 'partial' | 'server-won' | 'dropped', rate, fieldsApplied, fieldsKeptByServer, after, provenance?, via?, error?, adjustedByServer? }`. A scoped entry's fields are its own; an unscoped one's are all four. `dropped` is a 4xx (or a 5xx past its window). **A server rewrite (#765):** for a provider with `readbackFields` (AniList's `episodes` and `rewatches`), the drain compares the entry the write returned with what it sent (on a create, only the fields the create sent). Each field that came back different is in `adjustedByServer` as `{ field, sent, got }`, `error` names them (`AniList changed episodes from 12 to 0 after the write`), and a moved intended field is in `fieldsKeptByServer`, never `fieldsApplied`. The outcome follows the usual rule over what is left, so **`applied` + `error` + `adjustedByServer` is a valid combination**: the intended fields held and an unintended one moved (BAKI: `status` applied, `episodes` moved). A consumer must not read `applied` as clean. The item is still consumed (a retry would get the same rewrite), the cache takes the returned entry, `lastSyncError` gets the first such message and keeps it through the end-of-drain clear (the drain still sets `lastSyncAt`), and the next drain with no rewrite clears it. The reconcile review counts such a winner as not sent and returns its row with the error; the Shared Library leg counts a drop on each moved field that's in `provenance`, so a rewrite that repeats ends as a conflict. **`drainNow()`** waits for a drain in flight, then drains once; the merge's Shikimori leg runs after it. **`withQueueLock(fn)`** waits for a drain in flight and keeps a new one from starting until `fn` settles (a drain asked for meanwhile runs right after); Forget strips the queues under it.

An in-memory mutex (`syncInProgress`) prevents overlapping drains. Items are processed sequentially, and `tracker:rate-updated` is broadcast on both "applied" and "reconciled to server" paths so the UI stays consistent regardless of which branch fired. [Shikimori › The drain](./shikimori.md#the-drain) has Shikimori's pacing and its error classes.

A 5xx is often specific to one item, so unlike a 429 it does not stop the drain: one item that keeps answering 500 must not block every item behind it. The 5xx clock lives on the item's **newest** consumed entry (largest `queuedAt`), so a fresh edit to an item that is already failing starts a full window of its own. On each 5xx, `firstServerErrorAt` is set to now when the entry has no clock yet, or when more than 1 h has passed since `lastServerErrorAt` (the app was closed, offline or signed out); otherwise the item expires once `now - firstServerErrorAt >= 24 h`. `lastServerErrorAt` is then set to now. So only a continuous run of failed attempts, at the 60 s tick, can expire an edit, and a gap can only extend how long it is kept. The stamp is written where `dropConsumedEntries` would remove the entry: the live queue while the drain's owner is current, that owner's parked bucket otherwise. The clock persists with the entry, survives park and restore, and goes away with it when the item later succeeds or reconciles. A retry after a write that landed but answered 5xx is safe because the drift check sees the committed value and reconciles instead of writing again. A drain in which any item was kept on a 5xx leaves `lastSyncAt` alone and keeps the retry message, as the 401/403/429 stops do; an expiry drop on its own does not. A server rewrite (#765) sets `lastSyncAt` and keeps its message.

### Offline snapshots (#568)

The calendar, the friends activity feed and page 1 of the user's own history (#864, [Activity history](#activity-history)) are server-derived, user-scoped lists kept only for display, so they follow one rule, through the shared `trackers/display-snapshots.ts` helper: Shikimori's in the shikimori-sync service, AniList's in `anilist-snapshots.json`. The service keeps the last successful result **in memory** as `{ data, fetchedAt, userId }` (`getCachedCalendar` / `setCachedCalendar`, `getCachedFriendsActivity` / `setCachedFriendsActivity`, `getCachedHistory` / `setCachedHistory`). None is an electron-store key; Shikimori's persist to `userData/shikimori-snapshots.json` (#570, see [Storage](./storage.md#shikimori-display-snapshots-userdatashikimori-snapshotsjson-570)), so they survive a restart.

- **Per user.** Each snapshot carries the user id it was fetched for; read under another user it is no snapshot. A fetch that finishes after an account switch is returned to its caller but not stored, so it can't evict the new user's snapshot. `clearOfflineSnapshots()` drops them all, from `resetUserScopedState()` (logout and account switch).
- **Offline** (`offlineService.isOffline()`) the reads return the snapshot whatever its age or invalidation, as `{ data, fetchedAt, stale: true }`, or `{ data: [], fetchedAt: null, stale: true }` with none. The friends-activity read checks this first, so an offline call reaches neither `ensureFreshToken` nor `lookupByMalIds`.
- **Online** friends activity fetches every time and stores the result; the calendar keeps its 5-minute TTL. A failed fetch serves the snapshot with `stale: true`, and with none it throws as before. The renderer words a `stale` result neutrally ("Last updated …"), so a 500 never reads as "you are offline".
- **On disk** (#570). Every stored set rewrites the file for that user. At startup the service loads it only when its `userId` is the signed-in user and deletes it otherwise, so another account's lists are never shown; `clearOfflineSnapshots()` deletes it too. A loaded calendar starts invalidated, so the first online open refetches and an offline open serves it stale. Friends activity online always refetches anyway.
- A snapshot can list a since-removed friend and can show a status from before an offline rate edit; the stamp covers both, and the first online open refreshes.

### The Calendar view

`CalendarView.vue` renders a Mon–Sun grid of upcoming episodes for shows the user tracks as `watching` / `rewatching` / `planned`, from the resolved `calendar` source ([The calendar](#the-calendar-709); Shikimori's branch is in [Shikimori › Airing Calendar](./shikimori.md#airing-calendar)). The grid is N rows × 7 columns where N comes from the `calendarView` setting (`'week'` → 1, `'month'` → 4).

It computes `pageStart` from a locale-aware first-day-of-week (`Intl.Locale(navigator.language).getWeekInfo?.().firstDay` — falls back to Monday). It bins entries by `new Date(nextEpisodeAt)` (the ISO offset is preserved so the platform converts to local TZ) into the configured rows × 7 grid. On the current page the grid is forward-looking — entries with timestamps before `now()` are dropped, so an episode that already aired earlier today disappears from today's cell. Today's cell is highlighted; status chips render Watching / Rewatching / Planned.

Prev/next chevron buttons in the topbar shift `pageOffset` by ±1 page (1 week in week mode, 4 weeks in month mode). The center button shows the current range and clicking it resets to "now"; on past/future pages the `now()` floor is dropped (every entry that falls in the page range is shown) and the today highlight disappears. Settings → General → "Calendar View" toggles the mode and broadcasts a `calendar-view-changed` window event so the open view re-syncs without a manual refresh. The topbar refresh button passes `force: true`, which bypasses the cache online.

### Auto-download

`src/main/auto-downloader.ts` runs a forward-only worker that auto-queues newly-aired episodes for shows the user has explicitly subscribed to. Subscriptions live in `autoDownloadSubscriptions` and are managed per show from `AnimeDetailView` (an "Auto-download" pill next to "Add to Library", visible only when the show has a MAL ID, the `airing` source resolves (#706: a connected Shikimori or AniList; [Feature sources](#feature-sources)), and that source's details don't say the show is finished; an unknown status counts as not finished). A MyAnimeList-only account sees the pill disabled with a hint to connect AniList or Shikimori, and the same hint, with "Run now" disabled, under the switch in Settings > General.

`runAutoDownloadTick(reason)` is invoked from four places: ~30s after `app.whenReady` (`'startup'`), every 15 minutes (`'timer'`), after a rate refresh of the `airing` source (`'rates-refreshed'`: Shikimori's `afterBackgroundRefresh` in `ipc/shikimori.ipc.ts`, and AniList's instance `onRatesRefreshed` through `tickIfAiringSource` while AniList is the source), and via the `auto-dl:trigger` IPC ("Run now" button — `'manual'`). A 60s reentrancy lock + an in-flight flag coalesces overlapping triggers. The tick runs only while the resolved `airing` source has credentials; for a Shikimori-only user that is `shikimoriCredentials`, as before.

Each tick walks every subscription, asks the `airing` source's `getAiringInfo(malId)` for the aired count and total (cache-first: Shikimori's reads `shikimoriAnimeDetails[malId]` and refreshes it inline when the entry is missing or older than 6 h; a failed refresh keeps the stale entry, and no entry at all is `no-episodes-aired`), and walks integer episodes from `lastEnqueuedEpisodeInt + 1` to `episodes_aired`. For each candidate it dedupes against `downloadedEpisodes` (both `animeId:episodeInt:translationId` and legacy `animeId:episodeInt` keys), the live `downloadManager.getEpisodeGroups()` queue, and an in-tick set; resolves the translation by preferring the most-recent entry in `downloadedEpisodes` for the same `animeId` (falling back to the global `translationType` default with any author); probes the real height via `getEmbed`; and calls `downloadManager.enqueue(...)`. `lastEnqueuedEpisodeInt` is bumped after each successful enqueue or already-downloaded/already-queued detection (never on `no-translation`, so a not-yet-uploaded episode is retried next tick).

Hard cap of `MAX_ENQUEUES_PER_TICK = 10` per worker run protects against pathological cases (e.g. a show that suddenly reports `episodes_aired = 200`). At subscribe time, `lastEnqueuedEpisodeInt` is stamped to the current `episodes_aired`, so newly-subscribed shows never backfill — they only catch episodes that air *after* the subscription click. After each tick, `auto-dl:tick-result` broadcasts `{ ranAt, reason, enqueued, skipped, errors, details }`; per-episode `auto-dl:enqueued` fires with `{ animeId, episodeInt, animeName }`. `CalendarView` shows a ↻ chip on subscribed entries (hydrated once per mount via `auto-dl:list-subscriptions`); the master toggle, "Run now" button, and subscription list live in `Settings > General > Auto-download`. Disabling the master toggle makes ticks no-ops without dropping subscriptions.
