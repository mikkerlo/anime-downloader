# Data Flow

## Home / Continue Watching

`HomeView` is the default landing view. It calls `home:get-continue-watching`, which merges two local sources (no network) into a single, time-sorted list capped at 24 entries. The list is the **primary tracker's** (#698): `AppDeps.primaryEntries()` (`trackerRates.primaryEntries()`) reads that tracker's rate cache through its codec as `TrackerRateEntry` rows, `native` included, and is `[]` with no account. For a Shikimori primary that is `shikimoriUserRates`, unchanged, and the reply is byte-identical to 6.x's (`test/ipc/t4b-golden.test.ts`).

- **Resume rows** — entries in `watchProgress` where `watched !== true`, `position > 5`, `duration > 0`, and `position / duration < 0.95`. Collapsed to a single entry per anime: the most-recently-updated unfinished episode wins. Rows whose tracker status is `completed` are dropped — lingering local progress shouldn't drag a finished show back into Continue Watching.
- **Next-up rows** — entries with `values.status ∈ {watching, rewatching}` and `anime.episodesAired` null or 0 (no upper bound, as for AniList's long-running shows) or `values.episodes + 1 <= episodesAired`.

Dedup rule: if a `(animeId, _)` resume row exists, no Next-up row is emitted for that anime — Resume already represents the user's most recent intent on the show.

Sort order: descending tracker `updatedAt` — same rule as the list page's "To Watch" tab (`TrackerListView`, #707). Resume rows look up their tracker entry by `animeId` (via `smotretAnime.id`, else `malIdMap`) and inherit its `updatedAt`; if the anime isn't on the list, or its `updatedAt` is null or 0, the row falls back to its local `watchProgress.updatedAt`. A Next-up row with a null or 0 `updatedAt` sorts as now. Resume and Next-up rows are mixed in this single ordering.

The `malIdMap` joins and the emitted `malId` read the entry's `malId`, except on Shikimori, where they read `native.rate.target_id` as 6.x did: a row cached by an older version can lack it, and the codec's `malId` would fall back to `shikiAnime.id` and join a title that never joined before.

Poster + name resolution priority for each row: `library` → `downloadedAnime` → `malIdMap` → for Next rows only, the entry's `anime.poster` and `anime.title` (the codec's pick: for Shikimori `preview`, then `x96`, then `original`, prefixed with the Shikimori host when relative, and `russian || name`). Episode label prefers `animeCache[animeId].animeDetail.episodes[*].episodeFull`, else `Episode N`.

`HomeView` re-fetches on mount, on a 1-second-debounced `watch-progress-updated` window event (dispatched by `PlayerView`), and, through the same debounce, whenever the primary's own slots in `useTrackersStore` (`ratesByTracker[primary]`, `queuedAfterByTracker[primary]`) or `primary` itself change: a rate update or refresh for the primary, a queue change for it (the queued overlay) or a primary switch. A mirror's refresh or queue change doesn't refetch. Its "Recently added to your list" grid reads `primaryRates` too, under "From <primary tracker>" (`TRACKER_LABELS`), and its Refresh button kicks `refreshRates(primary)`, or nothing with no primary. Click → emits `open-anime` with `{ animeId, focusEpisodeInt }`. `App.vue` keeps a `focusEpisodeIntForAnime` map so the value flows into `AnimeDetailView` as a prop. `AnimeDetailView` watches `focusEpisodeInt` + `filteredEpisodes`; once ready it switches `currentPage` (via existing `goToPage`) and calls `scrollIntoView` on the matching `.ep-row[data-ep-int]`. The view emits `focus-applied` once per `animeId` so re-renders don't re-scroll.

## Anime Search & Browse

```
SearchView  -->  useSearchStore.run() / loadMore()
            -->  window.api.searchAdvanced(filters, cursor?)
            -->  ipcMain 'search:advanced'  (sanitize the filters)
            -->  searchAdvanced(): fetch smotret-anime.<domain>/api/series/?query|chips=...&limit=50&offset=N
                 (up to 4 pages per call, minimum-score phases, client-side genre filter)
            <--  { data: AdvancedSearchResult[], next, source }
            -->  AnimeCard grid  (+ Load more with `next`)
            -->  click card --> AnimeDetailView
```

SearchView uses `v-show` (never destroyed), and `useSearchStore` holds the filters, the submitted query and the loaded pages, so they persist across tab switches and opening a title (#798).

A query of 2+ code points also runs `window.api.searchLocal(query)` → `search:local` over the titles this PC has (#571), started before the remote search. Online its hits are the "In your library" section above the remote grid; offline they replace it. See [Renderer](./renderer.md#search-over-local-titles-571).

## Navigation State

```
Pinia store `useLibraryStore` (src/renderer/src/stores/library.ts) owns:
  currentView                — active top-level view ('home' | 'search' | ...)
  animeByView[view]          — the title last open in each stacked view (#111)
  history (lib/nav-history)  — one linear Back/Forward list of { view, animeId }
                               pages, in memory only, capped at 50 (#805)
  focusEpisodeIntForAnime    — episode to scroll to on AnimeDetailView mount
  actions: navigate, navigateToRoot, navigateToSettingsTab, openAnime,
           openAnimeIn, goBack, goForward, goBackOrRoot, clearFocusEpisode

Every navigation is a history push, as in a browser: a push after a Back
drops the entries ahead. A sidebar click pushes { view, animeByView[view] },
so each stacked view (home, search, library, tracker-list, friends, calendar,
recommendations) still returns to the title it last showed, with that
title's opened card and Recently viewed arming copied from its newest entry;
re-clicking the active item pushes the view's root. Leaving a page captures its scrollTop,
Settings tab and Recently viewed arming into its entry, and Back/Forward
restore them. Components call store actions directly — there is no
@open-anime / @navigate emit chain through App.vue.

Slice 4c adds two more stores:
  usePlayerStore   — playerState (PlayerPayload | null), openSeq,
                     animePrefs. Actions: openPlayer(payload),
                     closePlayer, saveAnimePrefs. AnimeDetailView calls
                     openPlayer directly with a typed payload; the old
                     playFile emit chain through App.vue is gone.
                     openPlayer bumps openSeq on every call, and App.vue
                     keys PlayerView on it, so each open is a fresh mount
                     (#790).
  useSettingsStore — shortcuts (resolved keyboard bindings),
                     ffmpegDownloading/Progress, fpcalcDownloading/Progress,
                     updateStatus (auto-updater banner). Owns three
                     lifetime-scoped IPC subscriptions
                     (onFfmpegDownloadProgress, onFpcalcDownloadProgress,
                     onUpdateStatus) — Pinia singleton, never disposed.
                     Action: loadShortcuts.

Slice 4d adds the last two stores:
  useShikimoriStore — user, loggedIn (computed), rates list,
                      animeDetails cache, syncStatus, offlineQueueLength.
                      Owns lifetime-scoped IPC subscriptions:
                      onTrackerRateUpdated (upserts into `rates`),
                      onTrackerRatesRefreshed (replaces `rates`), both
                      filtered to Shikimori since #697,
                      onShikimoriAnimeDetailsUpdated (upserts into
                      `animeDetails`), onTrackerOfflineQueueChanged,
                      onTrackerSyncStatus. Actions: refreshUser,
                      refreshRates, refreshSyncStatus,
                      refreshOfflineQueueLength, triggerSync, the last
                      four on the `tracker:*` channels since #717. App.vue's
                      ad-hoc shikimoriGetUser probe + ShikimoriView's,
                      HomeView's, and AnimeDetailView's per-component
                      subscriptions are gone — consumers read the store
                      and (where they need side effects on rate changes)
                      watch its reactive state.
  useDownloadsStore — groups (current download queue snapshot),
                      scanMergeProgress, fixMetadataProgress. Owns
                      onDownloadProgress, onScanMergeProgress,
                      onFixMetadataProgress. Action: refreshQueue.
                      DownloadsView reads from store; AnimeDetailView
                      watches groups; SettingsView reads
                      scan/fix progress for its banners.
```

For the full store + composable inventory, see [Renderer architecture](./renderer.md).

## Episode Loading & Translation Selection

```
AnimeDetailView  -->  getAnimeCache(id) --> instant render if cached and fresh
                 -->  getAnime(id) --> full anime with episode list (background-refresh)
                 -->  getEpisodesBatchCached(ids) --> cached translations, instant paint
                 -->  getEpisodesBatch(ids) --> network refresh (background), patches rows
                 -->  all active translations shown (no quality minimum)
                 -->  best quality per author+type deduplication
                 -->  checkFileStatus() --> which episodes exist on disk
                 -->  downloadedEpisodesGet(animeId) --> translation metadata for files

Episode list is paginated (30 per page) when anime has >30 TV episodes.
Only translations for the visible page are fetched (in batches of 5).
Cached translations are reused when revisiting a page.

For starred, downloaded or recently watched (last 90 days, #570) anime, the
full AnimeDetail payload is cached in `animeCache[animeId].animeDetail` with a
24h TTL, which these cachable titles skip (`stale: true`, a "Saved <date>"
stamp). AnimeDetailView calls
`getAnimeCache(id)` on mount: on a hit, the page renders instantly from the
cache while a background `getAnime(id)` refreshes the data; on miss, the
spinner stays up until the API responds. A per-mount generation counter +
`disposed` flag prevent stale background fetches from polluting state when
the user rapidly switches anime. Cache writes are gated on the same
`isCachable` scope; unstarring, the vanished-files sweep, deleting a downloaded
show and the completed-show cleanup evict the cache entry (and its poster) only
if the title is no longer cachable (not starred, not downloaded, not watched in
the last 90 days).

Cache-first, non-blocking open (#196): a cache-rendered open is fully
cache-first — episode translations paint from `get-episodes-batch-cached` (no
network) before `getEpisodesBatch` returns, then patch on the background
refresh. `getAnime` is fired as a non-blocking background refresh (not awaited
inline) so watch-progress / Shikimori / skip-detection mount-tail work doesn't
queue behind it; a *failing* background refresh keeps `dataSource: 'cache'` so
the offline chip never flips after a successful cache paint (the
`renderedFromCache` guard). `checkFileStatus` runs once per open. The cold open
(no cache, e.g. non-library anime — episodes are `isCachable`-gated too, so
they have no cache to serve) fetches the detail, then runs the episode batch +
file scan concurrently rather than stacking them. The first per-anime file scan
is async (`fsPromises.readdir`, `lib/episode-file-scan.ts`) so it never stalls
the single-threaded main process, and concurrent misses are deduped to one scan.

Store-level cost: every persisted key lives in one `config.json`, and raw
electron-store re-parses the whole file per `get` and rewrites it per `set`
(tens of ms once the file grows to several MB). `createStorageService` now
serves reads from an in-memory snapshot and `get-episodes-batch` persists a
page through `animeCacheService.updateEpisodes` — one write per page instead
of one read+write per episode — so an episode-batch reply no longer blocks
every other IPC handler for seconds. Quality probes coalesce their writes on a
debounce too (`updateQualityProbe`). The successful `get-anime` handler is the
only writer of the fresh detail (the renderer no longer echoes it back via a
`set-anime-cache` call; that channel is gone). Slow replies and store ops are
logged via `src/main/lib/perf.ts` (`[perf] …`).

Per-episode translation selector with priority chain:
  1. In download queue → locked to queued translation
  2. User per-episode override → user's manual pick
  3. Global default → matching type + author from top dropdowns

Multiple downloaded translations coexist per episode.
Downloaded translations marked with ⬇ icon in select dropdown.
Episode row shows Open/folder/delete when selected translation has a local file.
Shows Play (stream) and Download buttons when selected translation has no local file.
A small ⬇ badge indicates other translations are downloaded even if current isn't.

Global dropdowns set defaults; each episode can override independently.
Translation type dropdown shows episode counts: "Russian Subtitles (10/12)".
Each episode row shows colored type chip (RU SUB, EN DUB, etc.) + quality badge.
Dropdown groups translations by type (user's selected type first), sorted by quality desc.
```

## Quality Probing

```
AnimeDetailView probes actual stream quality from the embed API:
  1. On episode load + on translation type/author change
  2. Collects all visible translation IDs
  3. Probes embed API in batches of 5 → returns best stream height
  4. Stores in realQuality Map (translationId → actual height)
  5. All quality displays and download requests use probed height
  6. If reported height ≠ actual height, reports mismatch to main process
     (stored in-memory Map, dumpable to JSON from Debug tab)

getRealHeight(tr) = realQuality.get(tr.id) ?? tr.height
```

## Download Pipeline

```
1. User clicks DL / Download All
2. downloadEnqueue(DownloadRequest[]) — includes animeId, translationType, author
3. DownloadManager.enqueue():
   a. fetchEmbed(translationId) --> stream URLs + subtitlesUrl from embed API
   b. Select best quality stream URL <= requested height
   c. Create DownloadItem for video (stream URL) + subtitle (ass URL)
   d. Add to queue
4. Anime added to downloadedAnime store (appears in library)
5. Episode metadata (`downloadedEpisodes[animeId:episodeInt:translationId]`) is
   written when the VIDEO ITEM lands — by the `onVideoDownloaded` hook, keyed on
   that one item rather than on the group finishing, and NOT at enqueue time.
   This prevents cancelled or never-finished downloads from leaving a stale ⬇
   icon in the UI, and (#412) stops a failed sibling subtitle from suppressing
   the entry for a video that is already on disk. `onEpisodeComplete` re-writes
   the same entry afterwards as a repair path for queues persisted before the
   per-video write existed; both writers take their fields from the video item,
   so the two agree. It skips a group with no video item at all
   (`hasVideo === false`), which 3c produces from an embed that has a
   `subtitlesUrl` and no usable stream. When the write FAILS, the video item is
   marked with `item.error` so the row stops claiming a clean download — see
   "DownloadManager Hook Boundary" below for the whole policy.
6. processQueue(): run up to 2 concurrent downloads
   - Queued subtitles start before queued videos (#63): the .ass must be on
     disk before watch-while-downloading playback begins
7. startDownload():
   a. HTTP fetch with Range header (resume support), through `fetchWithTimeout`
      with a 60 s body idle timeout (#567): a transfer that stops sending
      rejects with `TimeoutError`, which takes the retry ladder like any other
      transport failure, and the `.part` stays for the next `Range` request
   b. Handle 416 (Range Not Satisfiable): delete .part, retry from zero
   c. Refuse a body that is clearly not video (#444), before anything is
      opened for writing — see "What 'completed' attests" below
   d. Pipe through Transform (speed tracking) to .part file
   e. On complete: rename .part --> final, check episode complete
      - UNLESS the built-in player holds the file (playerLockService, #63):
        the .part stays put and the episode's merge status is set to
        'deferred' (persisted). finalizeDeferred() renames + re-queues the
        merge when the player releases the file, and again at boot for crash
        recovery. Renaming under the player would EPERM on Windows and 404
        the player's anime-video:// URL everywhere.
   f. On failure: retry up to 3x with exponential backoff (up to 20
      attempts while attempts keep growing the .part, below) — EXCEPT a
      deterministic rejection from (c), which fails on the first response
      - The catch first awaits the write stream's 'close' (#597): on Node 21
        pipeline() rejects while the destroyed stream still has a write in
        flight (Node 22 and Electron 45's Node 24 wait for it), and a .part
        stat taken before that write lands would undercount the progress
        below and build the next Range from a short file, which then
        appends bytes the file already holds
      - Ownership after that await (#597 review): if another attempt now
        holds the item's abort controller, or the status is no longer
        'downloading' (a pause, cancel, resume or restart landed while the
        stream closed), the failed attempt only gives back its own slot and
        schedules nothing. Both deletes of the controller only remove the
        attempt's own, so a resumed attempt stays pausable. Every attempt
        gives its concurrency slot back exactly once, keyed on what it did
        (a retry, the 416 restart or the ownership return released it
        already), never on the item's status, which a pause + resume can
        turn 'queued' before an aborted attempt's catch runs
      - Progress-aware rung (#597): an attempt that grew the on-disk .part
        by >= 256 KiB (PROGRESS_RETRY_MIN_BYTES) past its own starting size
        (0 after a 200) retries at the SAME rung after a fixed 250 ms
        (PROGRESS_RETRY_DELAY_MS) instead of the 1/2/4 s ladder. A throttled
        transfer from a short keep-alive server ends in `TypeError:
        terminated` while still making progress. Progress is the .part size
        on disk, never item.bytesReceived (see PART_IN_FLIGHT_SLACK)
      - Attempt limit: 20 attempts per retry chain (RETRY_ATTEMPT_LIMIT),
        progress or not, then 'failed' with the last error. The count is
        startDownload's `attemptCount` parameter next to `retryCount`, both
        defaulting to 0, so a fresh start from processQueue() (a user
        resume, or the 416 restart in b) begins a new chain
8. broadcastProgress() every 500ms --> renderer updates
9. checkEpisodeComplete() --> trigger auto-merge if enabled
10. persistQueue() on every state change --> queue.json in userData
    - Atomic writes (tmp + rename) to prevent corruption
    - Debounced via queueMicrotask for bulk operations
    - Periodic persist every 5s while downloads are active
11. On app start: loadQueue() restores items from queue.json
    - In-progress/queued items restored as paused (URLs expire)
    - A URL on another smotret host moves to the chosen one (#684, #801);
      startDownload() rewrites again at fetch time, so a switch applies
      to an item already in the queue
    - Active merges reset to pending
    - .part files resumed via existing Range header logic
```

### What 'completed' attests

`completed` says bytes were transferred — it does **not** say a playable file
exists. That distinction is load-bearing because `completed` is what step 5
keys the `downloadedEpisodes` entry on, and that entry is durable: the file
satisfies `episodeFileExists`, so #421/#439's GC correctly refuses to collect
it, and the only recovery from a bogus ⬇ is deleting the file by hand.

#444 closed the one case where that was unambiguously wrong. An unauthenticated
request answered **200 with a web page** was streamed to the episode's final
filename and recorded `completed` (observed: 169 007 bytes, `totalBytes: 0`,
`ffprobe`: `moov atom not found`). `startDownload` now refuses a response whose
`Content-Type` is a **document** type — `text/html`, `application/xhtml+xml`,
`application/json`, `application/ld+json`, `text/xml`, `application/xml` — and
the item lands `failed` with that reason, so no completion hook and therefore no
`persistDownloadedEpisode` ever runs. `checkEpisodeComplete` is not called on
that path at all, and `allDone` *would* stay false if it were — a refused video
is not `completed` — so the group gate's repair write cannot fire either: the
refusal needs no change in `episode-completion.ts` / `downloaded-episodes.ts`.

Four properties of that rule, each a deliberate limit:

- **A denylist of wrong types, not an allowlist of video ones.** A false
  positive breaks the app's core function, which is worse than the bug. A stream
  served as `application/octet-stream`, or with **no `Content-Type` at all**,
  still downloads; a missing header is not grounds for rejection. `text/plain`
  is deliberately absent — it is what a dumb static server reaches for when it
  cannot guess a binary's type.
- **Video items only** (`item.kind === 'video'`). An `.ass` subtitle
  legitimately arrives as `text/plain` or `text/vtt`, so the same denylist on a
  subtitle would be a pure false-positive generator.
- **Both status paths**, 200 and 206. A Range reply is checked for the same
  reason the plain response is, and the resume arm is the worse of the two: it
  opens the `.part` with `'a'`, so an interstitial served `206` on Resume
  appends a page to bytes that were previously good. A legitimate resume
  answers with a video type or none, neither of which this rule touches.
- **Non-retryable.** A wrong content type is deterministic, so the catch skips
  the retry ladder for it: one fetch, not four, and the row says what was wrong
  immediately instead of ~7 s later.
- **The `.part` is left alone.** Nothing has been streamed at the point of
  refusal, so the only thing at stake is a `.part` from an earlier partial
  transfer whose `Range` the server ignored. It stays, consistent with every
  other failure on this path: `restart()` is what unlinks a `.part` (and
  re-resolves the embed, which is the recovery the failure message points at —
  `resume()` would re-fetch the same dead URL forever).

What this does **not** cover, and is deliberately not attempted: a truncated
transfer, a CDN error page served with a video content type, or any other body
that is the wrong bytes under the right label. Container validation (ffprobe /
`moov atom`) and treating `totalBytes: 0` as suspicious are options 3 and 2 in
#444 and are left to a separate issue; existing bad entries and files are not
repaired by this.

## Merge Pipeline

```
mergeCompleted(ffmpegPath, videoCodec):
  For each EpisodeGroup where video=completed:
    0. Skip groups whose merge status is 'deferred' (#63) — their video is
       still a .part under a player lock; finalizeDeferred() flips them to
       'pending' on player close / boot and re-triggers this pipeline
    1. Probe input duration via ffprobe (for accurate progress)
    2. With subtitle:  ffmpeg -i video.mp4 -i subs.ass -map 0:v -map 0:a -map 1:s
                       -c:v [copy|libx265|hevc_nvenc|...] -c:a copy -c:s ass
                       -disposition:s:0 default -metadata:s:s:0 language=<lang>
                       -metadata:s:s:0 title=<author> output.mkv
       Without:        ffmpeg -i video.mp4 -c:v [codec] -c:a copy output.mkv
    3. Subtitle language derived from translationType (subRu/voiceRu → rus, subEn/voiceEn → eng, else und)
    4. Subtitle track title set to translator name (authorsSummary)
    5. Progress calculated from timemark/duration (works for all codecs including GPU)
    6. Check that the output has the whole input (#815, docs/ffmpeg.md); a cut-short
       .mp4 fails the download item and keeps both sources. Otherwise delete the
       source .mp4 and .ass
    7. Fire the onMergeComplete listeners (each through its own dispatchHook,
       #574), AFTER the delete and not awaited. Ordering is load-bearing (#414): the handler's cold move
       snapshots the hot directory, so firing above the delete let the move
       relocate a source the merge was about to unlink and then fail on one it
       had already unlinked. The payload carries the merged .mkv's
       download-dir-relative path so the handler moves exactly that file.
       Dispatched OUTSIDE the ffmpeg try and gated on a local `merged` flag
       (#428): the try's catch unlinks the output and records 'failed', so a
       consumer bug inside it could delete a successfully merged file and blame
       ffmpeg. The flag, not a fall-through, because the catch also handles a
       cancelled merge and neither it nor a failure may fire a completion hook.
    8. Sequential merging (one at a time) enforced via lock. Merge hold
       (#516): while any player view is open no new group starts — the gate
       sits after the skip checks above and before 'merging' is set, and is
       re-checked after the probe. A held pass sets `heldRequest` (never
       `mergeRequested`, which would re-enter the cycle and spin) and ends
       the cycle; the group stays 'pending'. An in-flight merge finishes, at
       PRIORITY_LOW set in ffmpeg's 'start' handler. On the last player
       view's release, resumeHeldMerges() (lib/episode-completion.ts) takes
       `heldRequest` and calls mergeCompleted with paths and codec read
       fresh, without an autoMerge check. The 'merging' set is persisted
       before ffmpeg spawns, for the boot fallback in loadQueue.
    9. Merge can be cancelled (kills ffmpeg process, cleans up partial output)
   10. Quit (destroy()) persists the queue, starts no more downloads, kills
       the active merge and unlinks its partial .mkv; the 'merging' status
       survives to boot, where loadQueue unlinks a leftover .mkv if the .mp4
       is still there and resets the group to 'pending' (docs/ffmpeg.md, #516)

scanAndMerge(ffmpegPath, videoCodec):
  Scans all download folders for .mp4 without matching .mkv
  Merges with .ass subtitle if available
  Reports per-file progress via IPC callback
  Stops at the merge hold before the next file and reports the files left
  in `failed` (#516)
  Available from Settings > Debug tab

fixMetadata(ffmpegPath, ffprobePath):
  Scans downloaded MKVs with stored episode metadata
  Re-muxes with -c copy to set subtitle language, title, and default disposition
  Uses temp file + atomic rename to avoid corruption
  Available from Settings > Debug tab
```

## DownloadManager Hook Boundary

`DownloadManager` dispatches to four consumer hooks — `onVideoDownloaded`,
`onEpisodeComplete`, `onMergeComplete`, `onQueueComplete`. Boot
(`src/main/index.ts`) registers episode completion on all four, implemented by
`src/main/lib/episode-completion.ts`, before anything else subscribes.

**Two lists, two slots (#574).** `onVideoDownloaded` and `onMergeComplete` are
listener lists (`src/main/lib/listener-set.ts`): each registration appends,
listeners fire in registration order, and each call returns an unsubscribe that
removes only its own registration. Shared Library export work (S6c #576, S6d
#577) subscribes to them next to episode completion, and can no longer
unregister it — on the old single slot a second registration silently replaced
the first. `onEpisodeComplete` and `onQueueComplete` stay single slots: nothing
else subscribes to them. `playerPresenceService.onRelease` (`docs/ffmpeg.md`) is
a list for the same reason.

**Export ↔ download queue (#577).** An export that pre-fetches missing episodes
enqueues them through `downloadManager.enqueue`, after `addDownloadedAnime`, as
the detail page does; they are ordinary downloads from then on. While the job
runs it adds one listener to each list, `onVideoDownloaded` and
`onMergeComplete`, and removes both when it ends, pauses or is cancelled. The
listeners only wake the job's next readiness evaluation
(`evaluatePrefetchItem`, `docs/shared-library.md` "Pre-fetch"); the decision
reads the queue rows (`getItem`), `getMergeStatus`, `isMergeCycleActive()`,
`hasHeldMerge()` and episode completion's `isMergeExpected`, so it never
depends on an event having fired. The job never calls `mergeCompleted`.

**One error policy for all four (#428), per listener.** Every listener is
dispatched through its own call of the manager's private `dispatchHook`, so one
failing listener can't stop another, and a rejecting `onVideoDownloaded`
listener still marks the video row. When several listeners reject for one item,
`item.error` keeps only the **last** message: a subscriber that needs its own
failure reported records it itself (the export listeners keep their errors on
the export job and never mark a download row). `dispatchHook`:

- calls the consumer inside a `try`, and — if the consumer handed back a
  thenable — attaches a `.catch` to it, so a synchronous throw and a rejected
  promise get the same disposition. The four slots are typed
  `=> void | Promise<void>` so that the contract says this rather than leaving
  it to the far side of the slot. Before this, the disposition depended on
  whether the consumer happened to be declared `async`: a sync throw out of
  `onMergeComplete` fell into the ffmpeg `catch`, which `unlink`s the freshly
  merged `.mkv` and records the merge as `failed`, while the two timer
  dispatches turned a throw into an unhandled rejection or an uncaught
  exception raised from a `setTimeout` in the main process. The merge dispatch
  now also sits outside that try (see Merge Pipeline step 7), so the
  destructive path is structurally gone rather than merely absorbed.
- **awaits nothing.** The merge consumer awaits a cold-storage move; awaiting it
  here would hold `this.merging`, and every queued merge behind it, for a
  multi-GB cross-drive copy that the between-groups cancel check cannot
  interrupt. So no dispatch site's timing changes.
- logs the failure, and — for `onVideoDownloaded`, the only hook that carries a
  queue item — sets `item.error` on the video item. Nothing new is needed on the
  renderer side: `DownloadsView.vue` renders the video item's `error` whatever
  its status, so a `completed` row with an error shows the line. `dispatchHook`
  itself must never throw: its `onVideoDownloaded` call site sits inside
  `startDownload`'s `try`, whose `catch` re-queues with exponential backoff, so
  an escape would re-download a video that is already on disk.

**Why the video hook is the one that gets a row marked.** A lost
`downloadedEpisodes` entry is permanent. `lib/episode-file-scan.ts` never touches
the store and no filename carries a translation id, so `fileStatus` self-heals on
a rescan and `episodeMeta` structurally cannot — the result is a video on disk
with no Play and no Delete. Since `item.status` is already `completed` and
already persisted above the dispatch, an unmarked failure means the queue row
reports a clean download for an episode whose metadata is gone.

**A `false` return from `persistDownloadedEpisode` is not a failure.** It means
only `animeId <= 0 || !episodeInt` — an item that could never have been keyed and
so could never have been read back, which the rest of main skips quietly. That
gets a `console.warn` naming the item and nothing else; marking it would put a
permanent red line on every legitimately unkeyable (manual-scan) download. Only a
throw out of `store.get` / `store.set` marks the row.

**The repair write is guarded locally instead.** `onEpisodeComplete` re-writes
the same entry as a repair path, but an `EpisodeCompleteInfo` carries no queue
item, so there is no `item.error` to set — and an unguarded throw there would
skip the whole rest of that tail: the auto-merge, the cold move, the notification
and the skip analysis. So that one write has its own `try`/`catch` in the
handler, and the tail continues.

**`item.error` is never cleared.** If the primary per-video write fails and the
later repair write succeeds, the entry exists while the row still shows the
error. That is accepted deliberately: the error was true when it was set, and
adding a manager API to retract it buys less than it costs. "Clear completed"
removes completed rows anyway, so the line does not outlive the queue.

## File Management

```
AnimeDetailView checks disk on mount:
  fileCheckEpisodes(animeName, episodeInts[])
    --> for each episode: check .mkv first, then .mp4
    --> returns { episodeInt: { type, filePath } }

  downloadedEpisodesGet(animeId)
    --> returns { episodeInt: { translationType, author, quality, translationId } }

Actions per episode:
  Open     --> shell.openPath(filePath)       cross-platform default player
  Folder   --> shell.showItemInFolder(path)   cross-platform file explorer
  Delete   --> fs.unlink .mkv, .mp4, .ass     also cleans episode metadata
  Cancel   --> cancelByEpisode(animeName, episodeLabel)  cancel queued/active download;
               snapshots cancelled translations and drops their
               `downloadedEpisodes` entries when no file landed on disk

Metadata invariants:
  `downloaded-episodes-get` cross-checks each `downloadedEpisodes` entry against
  disk (tagged `[Author]` .mkv/.mp4, plus legacy untagged, in every configured
  root — `allConfiguredRoots()`, so `downloadDir`/fallback + `hotStorageDir` +
  `coldStorageDir` regardless of `storageMode`, not the mode-scoped
  `dirsForScan()`). Entries with no matching file and no active download are
  filtered out of the **return value**. Combined with the write being keyed on
  the video item landing, this makes the ⬇ icon a reliable signal that the file
  is actually present — and, since #412, one that appears for every video that
  is present rather than only for groups whose subtitle also succeeded.
  The getter does **not** write. It used to garbage-collect the store on the same
  pass, which made a `*_GET` destructive on whatever settings happened to be
  current — and it has three renderer callers (detail-view load, `PlayerView`,
  `use-open-episode`), so the sweep ran on opening a page, an episode or the
  player. #423 split the two halves: the filter above stayed, and collection
  moved to `coldStorageService.reconcileDownloadedEpisodes(activeTranslationIds)`,
  a whole-store pass hosted by a delayed `setTimeout` in `bootstrap` beside the
  other startup sweeps — a moment that is allowed to write. It logs
  `[storage] downloadedEpisodes reconcile: kept N, dropped M stale entries` only
  when it dropped something. The trade: a genuinely stale entry survives in the
  store until the next launch. It is invisible in the UI, but **not** cost-free,
  and the reason is a second reader that never passes through the getter's
  filter: `auto-downloader.ts` reads raw `downloadedEpisodes` keys in
  `isAlreadyDownloaded` (`src/main/auto-downloader.ts:201`, acted on at
  `src/main/auto-downloader.ts:320`) and in `mostRecentDownloadedTranslation`
  (`src/main/auto-downloader.ts:188`). So for the rest of the
  session a stale entry also stops auto-download from re-fetching that episode,
  and can steer its preferred-translation pick. That was equally true before
  this split — until whenever the user happened to open the page — so it is not
  a regression, and a once-per-launch collection is more predictable than one
  that depends on which pages got opened. Do not read this as "store size only"
  when touching auto-dl dedup. The store is also no longer self-healing on read.
  Only the reconcile persists a verdict, so the search scope is part of *its*
  invariant: when the scope moved with `storageMode` (before #421), one settings
  toggle deleted every entry for the anime being viewed, permanently — nothing
  rewrites the store when the setting comes back. Two guards keep it honest. The
  scope is mode-independent (`allConfiguredRoots()`), and the whole pass is
  skipped when `missingConfiguredRoot()` names a configured, non-empty **stored**
  root that is not on disk (unmounted drive, re-pointed or deleted setting). The
  `downloadsFallbackDir` fallback is exempt from that check: `downloadDir`
  defaults to `''`, so including it would report a missing root forever on a
  straight-to-advanced profile and disable collection for good. Skipping costs
  stale rows until the root returns, which is recoverable; the wipe was not.
  The scope is also every name the title has: the reconcile keeps an entry
  whose file is under the `downloadedAnime` first name, any record's names or
  the auto-download subscription's, as Prepare for offline and the export
  search, while the getter's filter stays on the first name because it never
  writes (#679). The getter deliberately has **no** root-readability branch —
  that guard existed to protect a `delete`, and the getter no longer has one.
  With a root away its cold-resident rows are simply missing from the return
  value until the drive is back (a Play button for an unmounted file would
  fail anyway), and the store still holds them because neither half writes in
  that state.
  Two behaviours are shared by the filter and the reconcile. An entry whose
  `animeId` has no `downloadedAnime` record is skipped by both (collecting
  orphans is a separate decision with its own blast radius). And a translation
  with a live group is exempt from both: that is what shows an in-progress
  episode's chip and lock state before any final file exists, and on the startup
  path it is what keeps a video that completed but was still parked as `.part`
  under the player lock at quit. `loadQueue` restores such items as `paused` and
  `getEpisodeGroups` skips only `cancelled`, so the group is still there; without
  the exemption every launch would delete that metadata. The reconcile's set is
  library-wide where the getter's is anime-filtered, which is sound rather than a
  widening: `getEpisodeGroups` keys its map on `translationId` alone, so one id
  already identifies one group. Both match on the entry **value**'s
  `translationId`, never on the key, because legacy two-part keys still exist.
  `download-cancel` prunes the entry only for a cancelled VIDEO item: the prune
  keeps an entry alive on `episodeFileExists`, which probes .mkv/.mp4 and never
  .part, so pruning on a subtitle cancel would delete the entry of a video still
  deferred under the player lock. `pruneDownloadedEpisode` shares both guards
  above — same predicate, same decision to delete metadata, one entry at a time
  instead of in bulk.

File scan cache (session-level, in-memory):
  fileCheckCache: Map<animeName, fullScanResult>
  - First call per anime: full readdirSync, result cached
  - Subsequent calls: return cached result, trigger async background rescan
  - Background rescan uses fsPromises.readdir; if results differ, updates cache
    and pushes file:episodes-changed IPC to renderer
  - Cache invalidated on: file:delete-episode, onEpisodeComplete, onMergeComplete
  - Cache cleared entirely on: storage:move-to-cold
  - file:open verifies existence; if missing, invalidates cache + returns error
```

## Completion-triggered cleanup

When a write to the primary tracker (`tracker:update-rate` or the player's
mark) flips a status to `completed` (and the prior status was not
`completed`), main resolves the smotret-anime entry from that tracker's
cached rate (`smotretAnime` field), checks `downloadedAnime[animeId]` and
`autoCleanupSnoozedAnimeIds[animeId]`, and broadcasts `cleanup:prompt` with
`{ animeId, animeName, malId }`. The same broadcast fires on the offline
fallback path so the prompt still appears for offline status flips.

`App.vue` listens and shows a toast (auto-dismisses after 30 s) with three
actions: open `CleanupModal` → calls `cleanup:execute`; "Keep" → dismiss;
"Don't ask for this show" → `cleanup:set-snoozed`. `cleanup:execute` deletes
the show folder in every storage dir, drops `downloadedAnime[animeId]` and
every `downloadedEpisodes` entry whose key starts with `${animeId}:`, and
prunes the anime/skip caches. `library`, `watchProgress`, and the Shikimori
rate are left intact. If active downloads exist for the show, the modal
chains `download:cancel-by-episode` first.

A "Cleanup files…" button in the AnimeDetailView header (visible when
`library-is-downloaded`) opens the same modal manually. Settings > Storage >
Cleanup prompts lists snoozed shows with un-snooze + reset-all controls.

## Library

```
Two sources merged and deduplicated:
  library         - manually starred anime (toggle from search)
  downloadedAnime - auto-added when downloads are enqueued

LibraryView shows both with indicators:
  Starred anime: star toggle
  Downloaded anime: "Remove files" button (deletes folder + store entry)

Overlaid on top of the merge, a local priority list:
  priorityAnimeIds - ordered ids the user flagged "high priority" (#269)

  Ids only; metadata is read from the merge above, so priority ⊆ library:
    library-set-priority(anime, true)  stars the title if it is not starred
    library-toggle (un-star)           drops the id from priorityAnimeIds
    library-get-priority               prunes unresolvable ids from the
    and library-set-priority's return  response (no write-back); both judge
                                       "resolvable" identically, so the read
                                       and the write return cannot disagree

  LibraryView renders it as a "Priority" pill in the tab strip, in stored
  (promote) order with a rank badge. The strip is gated on
  (hasStatuses || hasPriority), so it shows for signed-out users too — the
  other three pills are Shikimori-status filters and stay hidden without rates.
  AnimeCard carries the flag toggle in all four grids (Library, Search, Home,
  Shikimori); AnimeDetailView has a "Prioritize" button beside the star.
```
