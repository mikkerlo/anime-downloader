# Testing

Two runners gate a PR, split by what they touch (refactor epic #84, Phase 7),
and the rest run outside it on a real Syncplay server (#367; #489 at the end):

```bash
npm run test            # Vitest: unit + integration (no Electron)
npm run test:watch      # Vitest in watch mode
npm run test:coverage   # Vitest + v8 coverage; enforces per-seam thresholds
npm run test:e2e        # Playwright: drives the built app in out/ (run `npm run build` first)
npm run test:conformance  # Vitest against a real Syncplay server; needs SYNCPLAY_SERVER_BIN
```

## Layers

- **Unit** (`test/`) — pure logic and single units against fakes. Main-process
  services/`lib` use the in-memory `StorageService` fake
  (`test/helpers/in-memory-storage.ts`); renderer stores/composables stub
  `globalThis.window.api`. The `electron` module is mocked globally via
  `test/setup/electron-mock.ts` (wired through `vitest.config.ts` `setupFiles`),
  so service code that imports `electron` runs without a real runtime.
- **API fixture replay** (`test/api-clients/` + `test/fixtures/`) — recorded,
  anonymized `shikimori.one` / `smotret-anime.ru` responses replayed via a
  mocked `global.fetch`, asserting the client parsers in `src/main/shikimori.ts`
  and `src/main/smotret-api.ts`. Catches upstream schema drift that pure mocks
  can't. `test/fixtures-anonymization.test.ts` fails the build if a fixture ever
  carries a real-looking token (`Bearer …`, non-fake `access_token` /
  `refresh_token`). See `test/fixtures/shikimori/README.md` for the
  refresh + anonymization procedure.
- **Modelled server** (`test/helpers/syncplay-min-election-server.ts`) — a
  cut-down Syncplay server for the one seam hand-fed frames cannot express:
  `Room.getPosition()`'s `min(watchers)` election and the link latency that
  decides it. It stores `reported + forwardDelay`, stamps receipt on a separate
  axis, orders file-less watchers **last** in the election, and re-elects once a
  second — so "who the server says set the room" is a *result* rather than an
  input. That ordering was modelled as an *exclusion* until #307, which is not
  what the reference does: `Watcher.__lt__` (`server.py:834-839`) makes a
  file-less watcher compare as "not less than" anything and everything compare
  as less than it, while `Room.getPosition()` still folds `min()` over **every**
  watcher. Two consequences the old filter hid, and both are now pinned: a room
  in which nobody has announced yet still holds an election — naming its
  *first-inserted* watcher, since no comparison ever succeeds — and
  `Election.positions` lists every watcher compared, file-less ones included, so
  it is a record of the comparison rather than of who holds a file. `Set: {file:
  null}` clears membership, `Set: {file: {}}` is non-`None` membership and does
  not, an absent `file` key is no command at all, and modelled `List` renders a
  `None` file as `file: {}` as the reference does. `Set: {file: {}}` also
  *announces* nothing, which the conformance layer below is what found:
  `sendFileUpdate`'s guard (`server.py:175-178`) is `if watcher.getFile():`, a
  truthiness test that `{}` fails in Python exactly as `None` does, and the model
  relayed it unconditionally until #367.
  `test/services/syncplay-file-announcement.test.ts` holds that line in the PR
  gate so the nightly does not have to find it twice. The **unknown-position** arm
  of `__lt__` is deliberately unmodelled (`Watcher.position` is a non-nullable
  `number`), stated in the helper header rather than silently assumed
  equivalent. A `doSeek` or a pause change takes the reference's other path instead:
  a forced update that bypasses the election, carries the `ignoringOnTheFly`
  server counter and re-seats every watcher on the new position
  (`Room.setPosition`) — while deliberately *not* refreshing the room's
  `_lastUpdate`, so the next re-election runs from the last election rather than
  the last write and a playing room reads ahead of the playhead a seek just set.
  Drives real `SyncplayClient`s through the `net`/`tls` mocks
  (`test/services/syncplay-mirror-election.test.ts`, #277;
  `test/services/syncplay-mirror-drift.test.ts`, #279), and, through the
  two-peer harness below, real renderers on top of them
  (`test/services/syncplay-seek-crossfire.test.ts`, #361).

  Three knobs on top, all added by #279 and all defaulting to the reference's
  own behaviour. `forwardDelay` sets the `fd` in `reported + fd` to `'avrRtt/2'` (the
  reference's rule), `0`, or a fixed number of seconds — the mirror's deficit is
  `2d − fd` per election, and a single measurement at the reference's own rule
  cannot tell that apart from a bare `d`. `echoHoldCorrection` says whether the
  echo of a client's `clientLatencyCalculation` carries the server's hold
  correction; the reference's does, so **the default here is `true`**, and the
  one case that wants the uncorrected echo — under which a client's `serverRtt`
  reads ~1 s rather than the network RTT, which is the sample #279's clamp is
  sized for — opts out at its own call site. And `wire` is the readout of every
  outbound playstate stamped at *send*, alongside where the room read at that instant —
  `elections` reports what the server made of a frame one delay after the fact,
  which is not the same quantity.

  A fourth knob arrived with #384's item 4, and it is the only one whose
  default is *not* the reference's behaviour: `protocolTimeoutMs` models
  `PROTOCOL_TIMEOUT`, the drop a real server applies to a watcher that stops
  sending `State`, and it is **off** unless a caller names a duration. Off
  because every fixture here and all nineteen conformance scenarios predate it;
  the reference's own value is exported beside it as `PROTOCOL_TIMEOUT_MS` so
  nothing has to spell 12 500 out. What resets the clock is the part worth
  reading rather than assuming, and it is read off the real server by
  `conformance/syncplay-protocol-timeout.conformance.ts` rather than off
  `server.py`: a **`State` frame and nothing else**, a ping-only one carrying no
  `playstate` included, because the stamp sits above the guard the position work
  is behind. `Chat`, `Set` and `List` traffic refreshes nothing however often it
  arrives, so "silent" means *sends no `State`* and not *reports no position*.
  The one refresh the reference itself skips is the one inside its own
  `ignoringOnTheFly` window, which this model leaves off by default, so
  it stays out of scope here too rather than quietly diverging. The drop is
  quantised by the broadcast tick and not by the constant — a 12.5 s timeout on a
  1 s interval drops at 13 s — and `test/services/syncplay-protocol-timeout.test.ts`
  pins both edges from the pull-request gate, deriving them instead of writing
  them.
- **Integration** (`test/integration/`) — multi-service flows (auto-download
  tick, Shikimori offline-queue drain) wired through `test/helpers/app-harness.ts`
  (in-memory store + broadcast spy + stub HTTP/download seams). Not a full `App`
  reconstruction — each test composes only what it needs.
- **In-process IPC loop** (`test/setup/electron-mock.ts` → `test/ipc/`) — the
  global `electron` mock can close the bridge on itself: `ipcMain.handle`
  registrations are always recorded, and `__enableIpcLoop()` makes
  `ipcRenderer.invoke` route into them and return the handler's result. Both
  failure paths reject with the string a renderer actually sees — `Error
  invoking remote method '<channel>': <Name>: <message>` — for a handler that
  throws and for a channel nobody handled; `syncplay-bridge.test.ts` pins both
  shapes verbatim. The main→renderer half
  was already closed — a broadcaster that calls `__emit` lands on the same
  `ipcRenderer.on` registry the preload's `subscribe()` writes to — so a test
  can drive a real router, the real `src/preload/index.ts` and a real
  broadcast module against each other with no Electron runtime. Opt-in per
  file, because routing `invoke` changes what every other suite's bare spy
  returns; `__reset()` clears both registries and disarms it. It is **not** an
  IPC emulation: arguments and return values pass by reference where real IPC
  structured-clones them, and a file that declares its own `vi.mock('electron',
  …)` replaces this module wholesale, loop included.
  `test/ipc/syncplay-bridge.test.ts` (#361) is the first user — all 12
  `CHANNELS.SYNCPLAY_*` invoke channels and all 6 `EVENT_CHANNELS.SYNCPLAY_*`
  broadcasts, asserted against a census of the constants rather than a
  hand-written list, so an unwired thirteenth channel reds the file. The
  broadcast half exists at all because `src/main/ipc/syncplay-broadcasts.ts`
  extracted the six `syncplay.on(…) → broadcastToAll(…)` wirings out of
  `src/main/index.ts`, which coverage excludes and no test can import.
- **Two-peer interaction** (`test/helpers/syncplay-two-peer.ts`) — two complete
  Syncplay stacks in one Vitest process, each running the real composable, the
  real `src/preload/index.ts`, the real `src/main/ipc/syncplay.ipc.ts` and a real
  `SyncplayClient`, all four of them against a shared
  `MinElectionServer`. It exists to delete a stand-in:
  `test/services/syncplay-seek-crossfire.test.ts` used to carry a `LaggyElement`
  whose `apply()` was commented "the renderer's apply rule, verbatim" and was a
  hand-copied `Math.abs(…) <= 3`, so the shipped literal at
  `src/renderer/src/composables/use-syncplay-client.ts:1583` could drift from it
  and nothing would notice. Both peers now run the shipped rule. The file no
  longer pins that literal: #488 rewrote it to pin the yank's absence in both
  roles, and the window `[3.0, 4.0)` it held the literal in is now named only
  by `use-syncplay-client.test.ts`'s 1 Hz mirror-sourced playing-frames case.

  The loop is **not** built on the in-process IPC loop above, because that mock's
  registries are process-wide and keyed by channel name — two peers would
  overwrite each other's handlers. Each peer gets a private module graph instead
  (`vi.resetModules()` plus `vi.doMock` of `electron`, `net` and `tls`), which
  gives it its own IPC registries, its own sockets, its own `syncplay` singleton
  — the one `syncplay.ipc.ts` imports at module scope, and the reason a shared
  graph cannot work — and its own preload `api` object. The renderer half needs
  one production seam for the same reason, `SyncplayDeps.api` (#361 step 3),
  because `window.api` is one object per renderer and cannot be swapped around
  two interleaved mounts. Same non-emulation caveat as the IPC loop: payloads
  cross by reference, not structured-cloned. `HarnessVideo` models a playhead on
  the fake clock, a seek that takes `seekLandMs` to land, and queued
  `play`/`pause`/`seeked`/`loadedmetadata` tasks — deliberately not the composable
  test file's `fakeVideo`, which models a static playhead for 205 single-frame
  cases. While a write is in flight the element reports the **seek target**, not
  a frozen pre-write position: assigning `currentTime` updates the official
  playback position synchronously and it is only readiness that lags, so a
  second write arriving before the first lands replaces the target and the
  reading follows it. #368 corrected this from the opposite model on a capture
  against the stock build, and the sign is the whole point — a mid-seek peer
  announces too *high*, so it loses the server's `min()` election to a peer
  genuinely behind it rather than under-reporting its lateness and winning.
  It also carries a file identity, because losing one is a scenario rather than a
  detail: `reload(src)` rebinds the element the way an episode change does,
  dropping it to `HAVE_NOTHING` and bringing it back on a `loadedmetadata` that
  lands `bindGapMs` (500 ms by default) later, closing `hasAnnounceablePosition()`
  (#284) for the gap, which stops the peer's snapshots and is how a fixture
  walks main across the staleness thresholds without faking a clock. The element
  records its own seek writes, `readyState` transitions and loads, so "it was
  never written while it could not honour a write" is a claim read off the element
  rather than inferred. Callers own `vi.useFakeTimers()`; `advance()` steps the
  one shared clock in 50 ms slices and drains microtasks between them, because
  Vue's scheduler flushes on microtasks rather than on the timer queue. Three of
  the helper's contracts are enforced rather than documented. `advance()` rejects
  a duration that is not a whole number of slices. `seat()` refuses re-entry,
  because two seats in flight at once interleave `vi.resetModules()` and the
  `window.api` swap and hand back two silently cross-wired peers. And `dispose()`
  tears down every peer even when an earlier one throws, draining the room before
  it rethrows the first error — a case that mocks something `dispose()` calls used
  to abandon the peers queued behind the thrower *and* leave the room populated,
  so the next case's `room?.dispose()` re-ran the same throwing teardown and red
  a neighbour that had nothing wrong with it.
  `test/services/syncplay-two-peer-loop.test.ts` pins the harness itself — those
  three guards, the in-flight target reading above, both rejection shapes this
  bridge copy produces (the no-handler one and a handler that throws), the bind
  gap's `?? 500` default, held inside `(400, 600]` so neither a revert to the old
  `0` nor a move into the drag regime passes, and `goToEpisode()`'s ordering: the
  episode-index bump is flushed before the element rebinds, so the pre-flush
  episode-change watcher sees the element still bound to the *old* episode at
  `HAVE_METADATA`, the way it does in the app across `PlayerView`'s IPC await.
  That last one is sampled at the file push rather than on the wire, because
  merely swapping the two statements is observably nothing — a queued pre-flush
  watcher runs after both either way — and an `advance()`-driven `suspendMs`
  models the length of that await with the room still ticking. `suspendMs` is
  validated before the first write rather than on the way into `advance()`, and
  the guard pins that as a *no-op* — nothing announced, nothing rebound — since
  a bare `rejects.toThrow` passes against a late check too, and a late check
  leaves behind a half-switched peer no successful call can produce. A second
  `describe` at the foot of that file is a source-text census rather than a
  harness guard: it reads every `syncplay-two-peer-*.test.ts` sibling, itself
  included, and pins how many `goToEpisode(` call sites each one holds against
  source with comments and string *bodies* blanked. On the trunk it landed on,
  raw text over the glob returned 13 where the blanked form returned 10, so the
  form the number is a census *of* is half the claim; only the blanked half is
  pinned, and the guard's own prose names the call often enough to have raised
  the raw half already. The blanking pass is quote-aware because that decides
  the number rather than refining it: the glob carries 16 `harness://` literals,
  and a quote-unaware `//` rule truncates one mid-expression, leaves the quote
  open and swallows forward over real call sites — fewer than 10, and the
  adoption file's only site reads 0. The pin is the per-file map rather than
  the total for the same reason, so that variant reads `adoption: expected 1,
  got 0` instead of a bare total inviting whoever it reds to re-derive the pin
  downward against a file the scan can no longer see at all. A second case in
  that `describe` classifies those sites rather than counting them: each one
  must read `await` followed by an unconstrained member chain, so `await host.`,
  `await even.switcher.` and the `await expect(…).rejects` wrapper all pass,
  while a dropped `await` reds naming the offending `file:line` and the line's
  own source text. The chain is unconstrained deliberately — none of the ten
  sites reads `await goToEpisode(` verbatim, so hardcoding one receiver would
  red the other four shapes. A call Prettier reflowed so that `await` sits on
  the preceding line reds as unclassifiable rather than being skipped, which is
  the direction a source-text scan has to fail in. And
  `syncplay-seek-crossfire.test.ts` is the first scenario on it. Eight more
  scenario files sit on the same harness — the count read "six" while seven
  were listed, because #368 added the in-flight-seek file without moving it:
  `syncplay-two-peer-playpause.test.ts` (both directions, a peer
  joining a room that is already paused, and a peer's own pause not coming
  back), `syncplay-two-peer-seek-echo.test.ts` (a drag propagating, its echo
  suppressed on the originator, and the re-assert behind
  `SEEK_REASSERT_TOLERANCE_S` — the two cases there go red under *opposite*
  moves of that literal, which is what pins it as the cause),
  `syncplay-two-peer-ignore-counters.test.ts` (the `ignoringOnTheFly`
  bookkeeping across a clean round trip, two changes in flight, and a peer's
  forced update crossing our window),
  `syncplay-two-peer-adoption.test.ts` (the spectator mirror and the adoption
  latch, reached through an element that is not ready rather than through a seek
  that never lands — #368 moved that door, because a merely slow seek leaves the
  peer up at its target and adopted, not down at 0 — plus an element that drops
  to `HAVE_NOTHING`, and an episode change),
  `syncplay-two-peer-inflight-seek.test.ts` (the other half of that correction:
  a peer whose seek is still in flight announces the target, adopts, and wins
  `min()` with a position its element has not reached),
  `syncplay-two-peer-rtt.test.ts` (the `serverRtt / 2` position compensation and
  its pause gate, on a deliberately fat 500 ms link so the term is worth half a
  second rather than one slice), `syncplay-two-peer-mpv.test.ts` (mpv, #830) and
  `syncplay-two-peer-readiness.test.ts` (the ready gate, the one mechanism here
  with no wire playstate at all — one peer's `setSyncplayLocalReady(false)`
  travels `Set: {ready}` → `List` → `room-users` → the *other* peer's
  `watch(syncplayRoomUsers)` and pauses an element that received no state and
  made no call of its own) and `syncplay-two-peer-episode-change.test.ts` (until
  #486 every assertion there was a *characterisation* pin of #360's drag; since
  #486's forced seek to 0 they are guards that both peers land on the new
  episode's start and stay there, at the bind gaps and switch phases #360
  measured, plus the follower, both-press, paused-room and chained cases).
  The adoption file reads the mirror straight off the wire — an asserting frame
  carries a `paused` key and a mirror does not — which is what makes "this peer
  cannot drag the room to 0"
  an observation rather than an inference; the readiness file reads the same
  wire for the opposite claim, that a gate pause is announced as nothing,
  because the snapshot carries the user's intent rather than `v.paused`.
  A private-state reader on `Peer` is what makes the RTT file's premise a
  measurement rather than arithmetic over the link delay — `serverRtt` is
  projected onto nothing, not even `SyncplayStatus`, so `rtt()` joins
  `seekIntent()` and `counters()` as an element-access read of the real class.
  Each file's header records what it
  cannot isolate on this harness rather than asserting around it — the
  pause-on-join case is guarded twice, `pendingServerAck` is never observable
  as non-zero, the server never echoes a `client` key, the two staleness
  thresholds produce the same frame so only the first is pinned, and the RTT
  file sees the compensation only through the `doSeek` arm (a periodic carries
  the identical term and is never applied) and leaves the room-anchor axis of
  the same `serverRtt` to the single-client files, where the election it
  otherwise feeds back into can be held still.

  **The renderer-delivery knob (#513).** By default the whole renderer leg of a
  frame runs synchronously inside main's `emit`, so the gap between main
  handing a `remote-state` on and the renderer applying it is zero on the
  harness, and in the app it is an IPC hop. `Peer.holdRemoteState()` queues
  that peer's `remote-state` broadcasts at the hop (main still emits, `frames`
  and `broadcasts` still record them) until `releaseRemoteState()` delivers
  them in order. Whatever main does in the gap becomes reachable: its
  heartbeat, its ack, or a local event the renderer handles first.
  `syncplay-two-peer-pause-heartbeat-race.test.ts` uses it with a phase lock
  (press just after B's heartbeat, hold across B's next one) to make #513's
  shape 1, a heartbeat asserting the pre-apply `paused`, deterministic rather
  than ~1.7 % per press. Both directions are red on the pre-fix tree, and four
  more cases pin the marker's two clear rules and its TTL. The same file's
  shape-2 case uses the knob the other way round: it holds a foreign periodic,
  delivers the press, then releases the stale frame, which is red until the
  pending-pause hold arms post-adoption.
- **End-to-end** (`e2e/`) — Playwright drives the built Electron app, each
  launch on a temp profile from `e2e/helpers/profile.ts`: a boot smoke plus
  network-free flows (`e2e/navigation.spec.ts`: sidebar navigation, settings
  persistence round-trip, keyboard shortcuts; `e2e/anime-video.spec.ts`:
  crossorigin `<video>` + ranged `fetch()` over `anime-video://`). Search and
  live Shikimori sync are excluded (unit + integration cover them); the MKV
  seek spec runs apart, see Real-ffmpeg tests.
- **Conformance** (`conformance/`, #367) — the only layer whose subject is
  `MinElectionServer` itself rather than our code. Every fixture above believes
  the model; this one replays two-peer scenarios through real sockets against a
  real Syncplay 1.7.6 server and against the model in turn, and compares the two
  **on the wire** — `State.playstate`, the `Set: {user}` file relays, the `List`
  roster. Reaching into the model to ask what it thinks it did would be asking
  the thing under test. `conformance/helpers/trace-diff.ts` holds both position
  tolerances with the measurement each is sized from and a field-level ignore
  list, one entry per field naming its seam; a field the reference puts on the
  wire that nobody has decided about reds the suite
  (`syncplay-field-coverage.conformance.ts`). Full detail, including the two
  declared cadence differences and the scenarios loopback cannot reach, is in
  `conformance/README.md`.

  One scenario here is not a comparison of an existing model behaviour but the
  **source** of one. `syncplay-protocol-timeout.conformance.ts` was written and
  run before `MinElectionServer` could drop anyone, so its first run was red by
  construction, and the reference half of that red is where the `PROTOCOL_TIMEOUT`
  reset rule above was read: the real server's `"left"` notice, the surviving
  peer's next `List` without the dropped row, and the room re-electing off the
  departed watcher. Its premises assert all three before the comparison runs,
  because `assertConforms` throws and cannot tell agreement about a drop from
  agreement about nothing having happened.

  It runs nightly and on demand (`.github/workflows/syncplay-conformance.yml`),
  **not** in `quality`. It needs a Python server provisioned on the machine
  (`python3 -m venv` + `pip install --no-deps` from the pinned commit
  `993232ab095bb810593459bc705b3e6fc64ad161` — `--no-deps` because the declared
  set pulls 255 MB of PySide6 for a GUI the server entry point never starts), it
  takes about five minutes of wall clock — four until #384's item 4 added a
  scenario that spends 41 s of it holding a peer past a 12.5 s timeout — and a red
  there is a claim about an upstream project rather than about the PR's diff.
  `conformance/README.md` carries the derivation. If `SYNCPLAY_SERVER_BIN` is
  unset and nothing named `syncplay-server` is on `PATH` the harness **throws**
  rather than skipping — a conformance suite that quietly passes because it
  never ran is the failure mode it exists to rule out.

  Four of this layer's own properties are pinned from `quality`, because a
  nightly-only layer is not exercised by the pull request that breaks it.
  `test/conformance-workflow.test.ts` asserts that every piped step in the
  workflow runs under a shell that sets `pipefail`: without it a diverged suite
  exits with `tee`'s status and lands as a green nightly with nothing filed.
  `test/conformance-harness.test.ts` asserts the throw above actually happens —
  it did not, until #381: a missing binary reports `ENOENT` asynchronously, and
  the port `freePort()` handed out still answered for ~10 ms after its probe
  socket closed, so the readiness check passed against the probe's own corpse
  and `bootRealServer()` resolved in 9 ms against no server at all. The same
  file pins `reachesFieldPath()`, the predicate behind "reaches every compared
  field at least once", on the case that made its predecessor weaker than it
  read: a join notice satisfying `Set.user.[].file.name` with no `file` in it.
  It also pins the two option resolvers a scenario's declarations pass through,
  `peerOptions()` and `modelOptions()`, in both directions each. Both fail
  quietly rather than loudly if they are inverted — a peer that acks when it was
  told not to collapses the wait its scenario measures, and a modelled timeout
  resolved on for every scenario would start dropping watchers out of budgets
  written to keep them alive — and a quiet failure in a nightly-only layer is a
  night late at best.

  What this does and does not underwrite in the layers above. The mirror and
  two-peer fixtures split by what their *expected value* is derived from. One
  group is conditional on the model's election being the reference's, because
  the number or the name being asserted is the election's output: the whole of
  `syncplay-mirror-election.test.ts`, the drift arithmetic in
  `syncplay-mirror-drift.test.ts`, and everywhere a fixture says which peer the
  room ended up following. Those are what `conformance/` now backs, and what
  would move if the model turned out to be wrong. The other group is not
  conditional on it at all, because the quantity under test is our own client's
  rule and the server is only the courier that delivers a frame to it — the
  `SEEK_REASSERT_TOLERANCE_S` window, the `Math.abs(…) <= 3` apply rule, the
  `ignoringOnTheFly` bookkeeping, the readiness gate that produces no playstate
  at all. A wrong model would change which frames arrive in those files but not
  what the assertions mean.

  Three terms are conditional on *nothing* here and stay owned where they were,
  because loopback RTT measured 0.0003-0.0013 s across every run and cannot show
  them: `messageAge`, `forwardDelay` and `echoHoldCorrection`.
  `conformance/README.md` records them as unreached rather than as agreeing,
  which is the distinction that matters — a suite that reported agreement on a
  term it cannot observe would be worse than one that reports nothing.

## Structural (source-scanning) tests

A few tests assert things about source *text* rather than behaviour — most of
them in `test/renderer/components/player-lifecycle-scope.test.ts`, which pins
the ownership guards in `PlayerView.vue`. They are cheap and they catch a real
class of regression, but they fail silently in ways ordinary tests do not. Two
rules, both learned the hard way:

- **Pin the count, never just loop over the set.** A scan that walks a closed
  set of symbols and asserts "no unguarded site" cannot tell *no unguarded
  sites* from *no sites at all*. Dropping a symbol from the set — a one-line
  edit, and the way this kind of test rots — turns a red site green with
  nothing to notice it. The pinned per-flow count is the assertion that
  catches that.
- **An aggregate assertion is structurally blind to a dropped symbol.** Counting
  the enclosing blocks, files or functions a scan reached looks like a stronger
  check than counting sites, and it is not: whenever a *sibling* match keeps the
  same aggregate unit satisfied, the aggregate does not move. It is a useful
  shape check; it is never the assertion that catches set rot.

Blindness is the normal case rather than an occasional gap, and the ownership
scan in `player-lifecycle-scope.test.ts` is the measured example. Across its two
flows there are **33** symbol-set sites in **10** post-`await` blocks, and
**32** of those sites share a block with a sibling. So dropping one of the
**15** symbols moves the block count for exactly **one** of them —
`prepareMkvForPlayback(` in `goToEpisode`, the only site alone in its block. For
the other fourteen the block assertion reports the same number as before while a
guarded site has silently gone unguarded.

#317/#318 is where this nearly shipped a hole. Adding `reportPrepareError(` to
the symbol set during review moved the per-flow site counts 14→15 and 17→18 and
left both block counts at 5, because the newly matched site landed in a block
another symbol already kept red.

(Figures measured at #322 against the head of `main`; they move when
`SYMBOL_SET` does, and the pins in `SYMBOL_SCAN` are the live copy.)

Related, and the other way these tests go quietly wrong: a **positive** scan
over raw source is satisfied by a commented-out copy of the needle, so a
declaration deleted and left behind as a comment still reports green. Positive
scans read comment-stripped source; negative (`not.toContain`) scans read raw,
where stripping could only loosen them. See #302 and #321, and the per-site
notes in that test file.

`test/net-adoption-guard.test.ts` (#567) is the one scan that walks the
TypeScript AST instead of text: it fails on a direct bare `fetch` reference
in `src/main` outside `lib/net.ts` (a call, a default, an argument,
`globalThis.fetch`) and on `bypassOffline`; deliberate aliasing such as
`const g = globalThis; g.fetch` gets past it, so it catches accidents only.
Its negative assertion is backed by the two rules above:
a self-test feeds the scanner each reference shape, and the adopted sites are
pinned by count (nine `fetchWithTimeout` references), so a scanner that stops
finding anything goes red rather than green.

The third way out is to stop scanning: a text guard on `src/main/index.ts` exists
only because that file boots Electron at module scope and no test can import it,
so extracting the code it guards converts the guard into an ordinary assertion.
#409 did that for the four download-completion tails, now
`src/main/lib/episode-completion.ts` and covered by
`test/lib/episode-completion.test.ts`. Two of the three constraints the old
`wiring placement` block in `test/services/download-manager-episode-metadata.test.ts`
pinned as text were strictly weaker than what replaced them: "the metadata write
sits above the `.mp4` early return" became "a `.mkv` path still persists and is
not probed", and "the repair write is gated on `info.hasVideo`" became a pair of
calls whose store contents are compared. The third one, that the manager's single
`onVideoDownloaded` slot is claimed exactly once, is about the wiring rather than
about any tail, so it stays a counted text scan — there is nothing to import that
would answer it. That is the general shape: extraction removes the text guards
that were standing in for behaviour, and leaves the ones that are genuinely
about where a call site is.

## Typechecking the test tree

`npm run typecheck` is three projects, not two: `tsconfig.node.json` (main +
preload), `tsconfig.web.json` (renderer), and `tsconfig.test.json` (#400), which
covers `test/`, `conformance/` and `e2e/` plus the three runner configs
(`vitest.config.ts`, `vitest.conformance.config.ts`, `playwright.config.ts`).
Until #400 the test tree was only ever compiled by Vitest's esbuild transform,
which strips types without checking them — so a test could assert against a
shape the source had not had for months and still report green, and 154 real type
errors had accumulated behind that.

It runs under `vue-tsc`, matching `typecheck:web`, because tests mount real
SFCs. `tsc` happens to report the same diagnostics today (the `*.vue` shim in
`src/renderer/src/env.d.ts` is what resolves the imports either way), but only
`vue-tsc` gives a mounted component its real prop types, so `tsc` would be the
weaker of the two as soon as a test asserts on one.

The include set carries three ambient declaration sets alongside the test
directories — `src/shared/types/**/*.d.ts`, `src/preload/types.d.ts` and
`src/renderer/src/env.d.ts`. They are not decoration: a test importing a `src/`
module pulls that module into the program, and without the globals every
`SyncplayStatus` / `window.api` / `*.vue` reference inside it fails to resolve.

`scripts/` is deliberately outside the project. Those are plain `.mjs` CI
scripts: checking them would mean either `allowJs` or hand-written `.d.mts`
siblings that nothing verifies against the `.mjs` they describe, which is a
maintenance trap rather than a check. The seam shows in two places —
`test/check-version-not-lower.test.ts` and `test/check-lockfile-complete.test.ts`
import their subjects through a `@ts-expect-error` on the module specifier
(where `TS7016` is reported, not on the `import` keyword).

The `--composite false` asymmetry is deliberate: `typecheck:node` and
`typecheck:web` pass the flag, `typecheck:test` does not, because
`tsconfig.test.json` sets no `composite`. `TS6307` ("not listed within the file
list of project") is a composite-project diagnostic, so with `composite` absent
there is nothing for the flag to suppress — measured on a green tree: no
`composite` and no flag reports 0 errors, `composite: true` plus the flag also 0,
and `composite: true` without the flag reports 125 `TS6307`s from the 55 `src/`
files the test tree reaches transitively. `composite`, a root `references` entry
and the flag are one decision, not three: add any one of them and the other two
become necessary.

## IPC contract guard

`test/ipc-channels.test.ts` asserts every `CHANNELS` / `EVENT_CHANNELS` entry is
referenced as a symbol on both sides, has a registered `ipcMain.handle`, and has
a matching preload binding — so deleting a handler or binding fails the build.

## Version-ordering gate

`npm run check:version-not-lower` (`scripts/check-version-not-lower.mjs`, the
first `run` step of the CI `quality` job) fails a PR whose `package.json` version
is strictly below its base branch's; equal and greater both pass. The comparison
is numeric per component, not lexical, and the script splits into a pure
`check({ base, head })` plus a CLI that fetches the base's `package.json` — so
`test/check-version-not-lower.test.ts` drives the decision directly instead of
the four throwaway branches the alternative would need, and the 9-to-10 boundary
gets a real assertion rather than a case nobody constructs. Why the ordering
matters at all is in `docs/build.md`, "Version numbers and merge order".

## Lockfile-completeness gate

`npm run check:lockfile-complete` (`scripts/check-lockfile-complete.mjs`, in the
CI `quality` job right after the version gate and before `npm ci`) fails when a
`dependencies` / `optionalDependencies` / required-peer edge in
`package-lock.json`, or a root `devDependencies` edge, resolves to no entry
through the `node_modules` ancestry. The missing optional edge is the case that
matters: npm 10 accepts it and npm ≥ 11.6.2 rejects it in `npm ci`.
`test/check-lockfile-complete.test.ts` runs the walk on the repo's own lockfile
and on fixtures for each edge kind, the ancestry (scoped packages included, and
a cousin that a suffix match would wrongly accept) and peer optionality. It also
asserts the `quality` step order. Why and how to refresh the lockfile is in
`docs/build.md`, "The lockfile across npm 10 and npm 11".

## Line-citation gate

`npm run check:line-citations` (`scripts/check-line-citations.mjs`, in the CI
`quality` job between `check:subscription-contract` and `test:coverage`) checks
the `<path>:<line>` anchors written in comments and docs prose. Nothing else in
the job reads a number inside a comment, so before #336 these were repaired by
hand after the fact — four PRs' worth. It scans `src`, `test`, `docs`, `e2e`,
`scripts`, `.github` and the repo root — the root because `DESIGN.md` and
`CLAUDE.md` are prose about paths, and an unscanned file is invisible twice over:
its anchors are neither checked nor counted, so the gate prints OK.

It **fails** on an anchor whose path does not exist, whose line is past EOF, or
whose range starts after it ends. Whether the cited line *means* what the prose
says is not decidable, so the rest is a heuristic that only **warns**: an anchor
landing on a blank line, a bare brace or a comment line is usually stale. A
range is judged by its **start line only** — several legitimate ranges close on
a `}`. Since #344 that enumeration is **not uniform across extensions**. The
blank-line test runs on every scanned extension, `.md` included: no file
deliberately cites the blank line between two of its own paragraphs, which is
decidable on prose in a way the rest is not — and two of the five markdown
anchors in the tree were stale and landing exactly there. The other three tests
stay exempt for `.md`, and not for the same reason. The comment-line predicate
collides with Markdown's own emphasis syntax, measured: of the 135 markdown
lines it matches, 102 are `**bold**` openers and 25 open with a single `*` —
17 emphasis markers and 8 real bullets — leaving 8 that are genuinely
comment-shaped, and both lines #344 repaired *to*
are `**` openers, so running it on prose would red the gate on the repair
itself. The bare-brace and `<!--` predicates have no measured false positive in
either direction (all 16 brace matches sit inside fenced code blocks, and no
markdown line starts with `<!--`); they stay exempt on the argument that a
fenced `}` carries code semantics and that markup is not cited deliberately.

Four pinned counts are what give that teeth, for the reasons in *Structural
tests* above — two exact, one a floor and one a ceiling:

- **Suspicious landings, pinned exactly.** Every such landing on this tree was
  stale: #336 repaired all thirteen, and #344 repaired the two the narrowing
  above exposed — both anchors from
  `test/services/syncplay-mirror-election.test.ts` into `docs/syncplay.md`, one
  81 lines behind its subject and one 119. So the heuristic's measured
  false-positive rate on that population is zero, and the pin began there. What
  it holds now is the deliberate landings #486 left standing: #390's, in the
  `blankCommentsAndStrings` docstring in the two-peer loop test, whose subject
  *is* which `goToEpisode(` matches are comments rather than call sites, so its
  worked examples can only be comment lines; plus #384's, the premise correction
  in the conformance-harness header, which cites an *absence* and so has no code
  line to point at. The comment block above `SUSPICIOUS_LANDING_PIN` enumerates
  each of them with the reason it stays. A further deliberate landing
  raises the pin by the landings it adds, with its reason in the commit
  message. What the pin does **not** cover is an anchor landing on a live
  code line: that is checked for existence only. The four same-file anchors in
  the `suspiciousLanding()` comment are the clearest case — all four target
  `if (…)` lines, so while they are right no predicate here has anything to say
  about them. **What that does not mean is that they go stale invisibly**, and
  until #395 this paragraph said it did: it predicted that a single line inserted
  above the ladder re-points each at its neighbour's test, "green and wrong".
  #393 inserted exactly that line and the build went **red** and wrong. The
  predicates classify the anchor's *new* landing, not the `if (…)` line it used
  to name, and the ladder is interleaved with comment lines and closes its
  hash-comment branch on a bare `}` — so an insertion above it re-points one or
  two of the four onto lines the comment-line and bare-brace tests do catch,
  depending both on where the line goes and on what it is. Measured: a live-code
  line above the blank predicate's comment block catches two; directly above
  `if (text === '')` it catches one, the bare-brace anchor, because the first
  anchor then lands on the inserted line itself — and two again if that inserted
  line is a comment. #393 measured three of four on its own tree. Either way the
  landing count is exact, and the gate fails. Since #407 the drift check names
  them individually as well.
  The failure that produces is narrower than either prediction, and it is the
  part worth knowing: it names whichever siblings happened to land on a comment
  or a brace and says nothing about the ones that landed on live code, which are
  stale too and ride in underneath a failure about their neighbours. A reviewer
  who repairs what the gate named has repaired half the drift. `resolved` counts
  anchors that resolve, not anchors that are checked.
- **Uncheckable anchors.** Pathless `:NNN` anchors — shorthand that inherits
  its path from an earlier anchor, or a bare `(:NNN)` meaning "this file". None
  can be resolved, so the pin bounds how much the gate is blind to, and since
  #517 every one left is upstream Syncplay shorthand: that change spelled out
  each one naming a file in this repo, because an exact count cannot see an
  anchor whose target moved and nearly half of them had. Adding one reds the
  build, the report lists them all so the new one can be found, and the fix is
  almost always to give the anchor a resolvable path rather than raise the
  number. A bare basename more than one tracked file carries (`syncplay.ts` is
  both `src/main/syncplay.ts` and `src/renderer/src/stores/syncplay.ts`) is no
  longer counted here: it fails outright, naming every candidate, unless it is
  itself a root-level path (`README.md` names the root file).
- **Marked citations, floored at 90.** One of the two one-sided counts here,
  because the marked class can only shrink silently — see *The marked form*
  below. Falling below the floor reds; rising above it is free. #395 raised it
  from the 12 #372 set, where 52 anchors of slack let the verified population
  lose 81% of its members with the gate green; #459 took it 64 to 75 and #517
  to 90 with their retrofits, since slack is what stops a floor from binding.
- **Unmarked upstream `.py` anchors, capped at 261.** The other one-sided count,
  and the only one where *growth* is the hazard, so it is the floor's mirror image
  and is compared the other way. Nothing in this repo resolves a Python target:
  each of these is counted as unresolvable by construction, no landing predicate
  ever runs on it, and its line number is never compared with anything. 261
  anchors across 27 citing files, and **none of them carries a quote** — which is
  why the count is of the *unmarked* ones rather than a widening of `marked`
  above, whose printed line says "verified against their target" and would be
  false by 261 in a single step. One more than the cap reds the PR that writes it,
  which is the property a floor could not deliver: `analyze()` has no notion of
  "added in this PR" and a floor only says the count must not fall, so a new
  unmarked upstream anchor would arrive green. The 261 already here are
  grandfathered rather than retrofitted under duress, and a retrofit lowers the
  count, so the number ratchets toward zero. The hash-comment predicate learned
  `.py` in the same change — 0 occurrences today, since no Python target resolves
  for it to fire on, so it is covered by a fixture rather than by the tree and the
  hole is closed before the population arrives. Re-measuring the cap has one
  trap worth knowing, and it is deliberately written here without a number: a
  direct scan of tracked files over-counts the gate, because it also sees the
  citation-shaped fixture strings inside `test/check-line-citations.test.ts`,
  which sits in `EXCLUDED_PATHS`. That gap is a property of the fixture file
  rather than of the tree, and it grows with every fixture added, which is
  exactly how a census of it kept being carried forward wrong: #457 adjusted
  a figure that was already stale while in fact adding several fixture
  strings, and #395 step 2 added more of its own. Pin against what the gate
  itself reports, not what a hand census does. The cap last rose
  by one, for a qualifier on `RoomManager.broadcast` in
  `test/services/syncplay-two-peer-adoption.test.ts` naming the default-config
  branch that constructs the room manager — spelled out there and deliberately
  not repeated here, because an upstream anchor written into this paragraph is
  counted by the very cap the paragraph describes. The reason for a rise goes in
  the commit message, as the failure text requires.
- **Marked upstream `.py` anchors — printed, with no pin.** The cap above bounds
  the *unmarked* half, and a marked `.py` anchor is in neither printed count
  that sounds like it: the quote is extracted before the extension gate, so
  marking one takes it out of the cap, and the gate's `continue` for a foreign
  extension then fires before the quote is ever compared with anything. So it
  leaves the `marked quotes` line alone too — that line says "verified against
  their target", and this class is verified by nothing in the `quality` run. **A
  marked upstream anchor carries its evidence for a human reader, and since #395
  step 2 for a machine as well**: the quote lets a reviewer check the citation
  with no upstream tree at hand, and the nightly check in
  `scripts/check-upstream-citations.mjs` compares it against the installed
  upstream line, because there the target is on disk and the foreign-extension
  `continue` has been lifted by an injected extension set. Mechanical
  verification therefore holds for this class in the nightly run and not in
  `quality`, which is the split *The nightly upstream check* below describes. The
  count is left for the gate to print, and the figure exists to keep the class
  visible rather than to clear a backlog — folded into either neighbour it would
  falsify that line's own sentence, and left unprinted the class could grow with
  every figure on the gate's output unmoved. It takes no pin in either direction:
  marking an upstream anchor is the remedy the cap's failure text recommends, so
  a floor would penalise the retrofit and a ceiling would penalise the cure.

**Write the shortest path suffix only one file matches.** The resolver accepts
any unique suffix of a tracked path, and checks it exactly as it checks a full
one — `composables/use-syncplay-client.ts` resolves, and a wrong directory fails
as a missing file rather than falling back to the basename. The full
repo-relative path is always correct and is what a repair should reach for when
the line has room; when it does not, a leading directory or two keeps the anchor
inside its paragraph instead of pushing a comment past 130 columns, and if that
suffix ever stops being unique the anchor fails as ambiguous, with every file
it could mean in the message — it does not go quiet.

**Spell the path even for the same file.** A `(:NNN)` pointing back into the
file it sits in, and a `:NNN` leaning on the anchor before it, are counted and
never checked — #517 found 41 of 82 stale, every self-reference in
`src/main/syncplay.ts` among them. In a file that cites itself, write a short
unique suffix (`main/syncplay.ts:NNN`), and write the numbers last: any rewrap
of the comment around them moves every target below it, the ones just written
included.

A quote or a closing brace before a `:NNN` is not an anchor: the Syncplay wire
transcripts in `docs/syncplay.md` quote JSON whose values parse as pathless
anchors, and there is nothing to spell out in a `"position"` value. Counting
them meant the pin partly measured non-citations, and appending a transcript
line redded the gate with advice its author could not follow.

Citations to files outside the repo pass because their extension is one this
repo does not contain — that rule, not a filename allowlist, is also what keeps
`syncplay.pl:8999` (a host and port) from reporting as a missing file.
`test/check-line-citations.test.ts` drives the analyzer over synthetic corpora
rather than the real tree, whose counts are the pins themselves.

### What `resolved` does and does not attest

`resolved: N` says that N anchors name a file that exists and a line that is not
obviously blank, braced or commented. It is **not a claim about meaning.** #344
audited the four markdown anchors outside its own repair, cleared them on the
grounds that they landed on live prose "on their exact subjects", and two of
them went **87 lines** stale within three days — a whole subsystem section was
inserted above their targets — with `check:line-citations` green the whole time.
Landing on live prose is what the heuristic cannot see, and prose cannot be told
from prose by looking at one line in isolation.

**The marked form is the convention for a new anchor whose target is prose.**
Write the citation as `path:NN ("quoted text")` and the gate asserts the quote
still occurs at that line, or anywhere inside that range. The quote may wrap
across adjacent comment lines; both sides are normalized (Markdown emphasis and
backticks dropped, whitespace collapsed) before comparing, so a quote may
include or omit the target's `**`. This is the one part of the gate that judges
meaning, and it can, because the comparison is a substring test against a string
the comment already contains rather than a judgement about prose.
That assertion needs the target on disk, so it does **not** hold for an upstream
`.py` anchor: the form is checked and the content is not, and those anchors are
counted on their own printed line rather than inside `marked quotes`.

- **It hard-fails, and the count has a floor rather than a pin.** A quote found
  elsewhere in the file is reported as **drift**, with the corrected line named,
  which makes the repair mechanical; a quote found nowhere is reported as
  **stale**. If a drifted quote matches several lines the gate names them all and
  refuses to guess. The escape hatch for a citation that genuinely means "around
  here" is to not mark it, which degrades to the rest of this gate rather than to
  a silenced failure — but since #372 that costs a deliberate lowering of
  `MARKED_PIN` rather than nothing, because the class is one-sided: it cannot
  grow silently (marking is opt-in, so every arrival is deliberate) but it *can*
  shrink silently, and shrinking is the direction that costs coverage.
- **Multiplicity governs the drift report only.** If the quote is at the cited
  span, the citation is right and how many other lines carry the same text is
  not a question anyone asked. Fifteen of the tree's single-line anchors target
  a line that is not unique in its file, and four of the twelve markdown anchors
  are self-file citations, where marking one necessarily puts the quoted string
  on the citing line as well.
- **The spelling admits no slack, and that is the design.** The quote must open
  immediately after the citation — one space, one paren, one double quote, the
  citation optionally closed by a backtick. Measured tree-wide: no slack selects
  exactly the marked anchors; a ten-character gap admits three more, all of them
  scare-quoted concepts or lines of UI copy sitting next to an anchor; triggering
  on mere adjacency admits 75 candidates for two true ones. The measurement is
  recorded in `scripts/check-line-citations.mjs` beside the pattern, because the
  first loosening re-imports that population.

All twelve markdown-target anchors in the tree are written in this form. The 107
code-target anchors are not: they keep the landing heuristic as partial cover,
and each retrofit would be a fresh claim about what a line means, so they are a
separate job. A range is still classified by its **start line** for the brace and
comment predicates — thirteen legitimate ranges close on a `}` — but since #366
the **blank-line** predicate also runs on every line of a range after its start,
its **end line included** — a range whose last line is a paragraph gap has slid
just as surely as one with a gap in the middle. That measures zero hits today and
catches a range that has slid across a paragraph gap.

### Drift: the anchor that resolves and is still wrong

The class above has a second half, and unlike "landed on live prose" it is
decidable. When a file grows above a cited line the anchor does not break: it
resolves, it lands on live code, and it names something else. #371 inserted the
auto-advance overlay above `PlayerView.vue`'s `<video>` bindings, so line 2835
stopped being the `@loadedmetadata` binding and became a modal `<div>`, with the
binding pushed 59 lines down; the anchor in `test/helpers/syncplay-two-peer.ts`
never moved, and this gate was green throughout. That is the worked example
here, and deliberately the only one: on #408 one editing round left three
anchors a line short and the landing heuristic flagged exactly the one that
happened to sit on a comment, but this gate would not have caught the other two
either. All three were hand retargets, and a changed number is exempt by
construction — see "What it does not catch" below. #408 is evidence for the
practice the gate asks for rather than for the gate: **let the gate tell you the
new line; do not pre-count it.**

Since #407 the gate reads each cited line **as the base revision of this branch
had it** and compares. The rule is an occurrence count rather than a resolution
check, because resolution is precisely the part that already passes:

- **The precondition is an unchanged anchor token.** The same `path:N` string has
  to occur somewhere in the base version of the citing file. An anchor this
  branch wrote or retargeted has no base claim to hold it to and is exempt.
  Ranges are compared at **both** ends here, unlike the landing heuristics, whose
  start-line-only rule exists to avoid redding the ranges that legitimately close
  on a `}`.
- **The comparison is whole-line equality**, after the same normalization the
  marked form uses. A substring test would make every `}` and `return` match half
  its file and an empty line match all of it. Since normalization collapses
  whitespace, reindenting a cited line is not a change.
- **An in-place edit passes.** If the base content appears nowhere else in the
  head file, the line was reworded where it stands and there is no other line the
  anchor could have meant instead. Rewording a cited line is the most ordinary
  edit in the repo, and the author would have no number to copy in response.
- **So does an edit to one of several identical lines.** The elsewhere-search
  alone reds that, having found the other copies, so a count decides it: drift is
  reported only when the head file holds **at least as many** copies of the old
  content as the base did. One fewer means the cited copy went away rather than
  moved.
- **It is a hard failure and carries no pin.** Every other class here is a
  population with a legitimate steady state. This one has none, and a pin would
  do nothing but record how many wrong numbers the tree is currently carrying.

**What it does not catch**, all four by construction rather than by oversight:

- **A hand retarget that lands short.** Editing the number changes the token, the
  token is the precondition, and so the gate has nothing to compare and says
  nothing. The practice that follows is the point of the whole gate: **let the
  gate tell you the new line; do not pre-count it.** Leave the stale number where
  it is, run the gate, and copy the line out of the failure it prints.
- **Drift that is already on `main`.** The comparison is diff-scoped, so an
  anchor that went stale in some earlier branch reads identically in base and
  head and is invisible here. That is deliberate: it keeps the gate from opening
  with a backlog that nobody in the current PR caused, at the cost of never
  finding one.
- **The semantic case, still.** A line whose content is untouched but whose
  meaning moved — the function around it renamed, the condition it sits under
  inverted — is not a string comparison away from being caught, and nothing in
  #407 changes that.
- **An anchor in a file the base does not carry.** The unchanged-token
  precondition needs base content for the *citing* file, and a file this branch
  adds has none, so the anchor reaches no comparison at all. Since #420 that is no
  longer silent: those anchors are listed on their own advisory line, below.

**The exemption for a new citing file is not a clearance, so the gate now names
it.** An anchor in a file the branch adds was measured against the branch's own
earlier state, which a base-vs-head comparison cannot see, so it may already have
gone stale before the base was merged in. That is not a theoretical concern. #417
added `test/services/download-manager-episode-metadata.test.ts`, whose comment
cited `src/main/download-manager.ts` at line 533, the write of
`item.quality = best.height`. Bringing `main` in put #410's eight added lines
above it and the write moved to line 541. Drift skipped it because the base did
not carry the citing file, and the landing heuristic missed it too: post-merge,
line 533 is a `try {`, which is not blank, not a closer and not a comment marker.
Nothing about the landing was suspicious; it simply named the wrong statement. A
manual sweep of the merge's nine files caught it, and nothing in the gate would
have.

Since #420 those anchors print on their own advisory line, immediately after the
`drift:` line and never folded into it — the scanned-against-compared cross-checks
in PR descriptions read `driftChecked` as it stands, and a third number absorbed
into it would change what it means. Each anchor is listed in the `at: cites …`
shape the resolve failures use, in scan order, followed by the remedy. Reading it:

- **It covers new files only**, so `0` here does **not** mean this branch's new
  anchors were checked. An anchor a branch adds to a file the base *does* carry
  fails the **third** term of the precondition instead — the base parsed no such
  token — and is not in this bucket. That arm cannot tell a brand-new anchor from
  a deliberate hand retarget, which is #407's stated limit, so collecting it would
  fill the bucket with retargets. Separating the two populations is worth its own
  issue and is deliberately not attempted here.
- **A renamed citing file lands in the bucket wholesale.** Absent-from-the-base
  covers a file this branch renamed into place as well as one it added, so a
  `git mv` of a heavily-cited test file puts every one of its anchors here on a PR
  that wrote no citations at all. Nothing is wrong when that happens — the base
  cannot vouch for them under the new path — but it is the one way the advisory
  gets loud on a PR that never touched a citation, so it is documented rather than
  left to be discovered. An unexplained wall of advisory lines is how an advisory
  becomes ignorable.
- **An anchor whose *target* the branch adds or renames is not collected.** There
  is no base content for the target either, so there is nothing an author could be
  told to compare against, and a rename that broke the anchor is already the
  resolver's business.
- **The remedy is the marked form**, and it reaches through the exemption because
  quote verification runs outside the base guard. On the shape above, a marked
  anchor would have **failed** at line 533 and **named line 541** as the drift
  target. It reports the correction rather than applying it, which is the same
  bargain the rest of this gate offers. **A marked anchor is therefore not
  collected here at all**: it has already been checked against its target, so
  listing it would advise its author to do what they did. Marking one shortens
  the advisory by exactly that line.
- **The bucket is deliberately unpinned, and a pin should not be added later.**
  `SUSPICIOUS_LANDING_PIN` and `UNCHECKABLE_PIN` count properties of the head
  tree, so a value measured on `main` stays valid on every branch. This count is
  base-relative, for the same diff-scoping reason as the bullet above, and on
  `main` the base tree and the head tree are the same object — so it measures zero
  by construction rather than by luck, while being non-zero on precisely the PRs
  it exists to notice. An exact pin at zero therefore reds every PR that adds a
  cited test file, with "edit the pin" as the only repair; a `MARKED_PIN`-shaped
  floor at zero is unfalsifiable, and a ceiling at zero is the exact pin again.
  Advisory is the design here, not a fallback.
- **A merge is the common case, not the only one.** The within-branch variant —
  commit 1 adds the anchor, commit 3 shifts the target, no merge involved — lands
  in the same bucket, and it is also the case this route cannot catch even in
  principle. The complete fix compares against the state the author measured,
  found by walking the citing file's own history, and CI blocks it: neither
  `actions/checkout` step in `.github/workflows/check.yml` sets `fetch-depth`, so
  the clone is depth 1 and there is no history to walk. **The bucket therefore
  does not mean "checked."** It means this is where a stale new-file anchor would
  be hiding.

`test/check-line-citations.test.ts` drives both trees as synthetic corpora
through injected readers, so nothing in the suite shells out to git, and the
`#371` fixture is built at that file's real line numbers so the assertion reads
`2894`. The base plan is a pure function with its own table — merge-base against
the tracking ref locally, the base tip in CI, and failure rather than a skip when
CI has neither — because a wrong answer there breaks the gate in the one place it
has to run.

That table routes on `CI` **before** the tracking ref, which is the opposite of
how it reads. In CI the tracking ref is present by the time this gate runs, even
though the checkout is depth 1 with only the PR ref: `check:version-not-lower`
runs earlier in the same job and fetches one shallow base ref, and that fetch
also writes `refs/remotes/origin/<base>`, because `actions/checkout` builds the
clone with `git remote add` and its `remote.origin.fetch` wildcard makes the
update opportunistic. Routing on the ref would therefore send CI down
`merge-base`, where `git merge-base` exits 1 having found nothing — at depth 1
HEAD's parents are outside the shallow boundary. A row in the table pins that
case on its own, because it is the combination CI actually presents.

### The nightly upstream check

The cap above bounds the upstream-Python anchors; it cannot check one, because
nothing in this repo resolves a Python target. `npm run check:upstream-citations`
(`scripts/check-upstream-citations.mjs`) does check them, and it runs in
`.github/workflows/syncplay-conformance.yml` rather than in `quality` — the
nightly job that already provisions a pinned Syncplay tree. Vendoring a copy
would put thousands of lines of upstream source in the repo and a second thing
to keep in step with the pin; fetching one during `quality` would put the
network on every pull request's critical path, to settle a number inside a
comment. The nightly reads the tree pip already installed, so the anchors are
attested against the same artefact the conformance suite is believed against,
rather than against a second copy that could differ.

Four classes are reported, each finding carrying its citer, its anchor, the
predicate that flagged it and the commit it was measured against:

- **anchors that do not resolve** — a path the installed tree does not carry, or
  a line past the end of the file;
- **ranges that cross a `def`/`class` boundary** — the predicate this check adds.
  The **start line is exempt** and that exemption is the whole design: measured
  over the 165 ranged upstream anchors at the pin, counting the start line flags
  **97** of them, every one of which cites a function from its own signature,
  which is the correct way to cite a function. Exempting it flags **0**, so the
  predicate ships against a clean tree and its first flag is news. The end line
  stays in scope, and only the first boundary in a range is reported;
- **suspicious landings on an upstream line** — the existing ladder, which never
  fires in `quality` because a Python target cannot resolve there. **None**
  exists at the pin: the one there was, `docs/syncplay.md` citing
  `_allowTLSconnections()` whole across the gap below its `open()` calls, was
  repaired by splitting it into the opens and the `except` arm's fall-back, each
  marked with its range's end line (#511). The allow-list keeps its key of
  **citer and anchor together** for any future entry, not a count, which would
  hold while a different anchor slid onto a different blank line;
- **marked anchors whose quote has rotted** — the content half of the marked form,
  which `quality` can only check the spelling of.

All of those figures are pinned to the commit `993232ab…`, read from the
workflow's own install line and confirmed against the installed distribution's
`direct_url.json` before a single anchor is examined: a mismatch aborts with both
shas rather than reporting line numbers measured against the wrong tree. A
marked upstream anchor is therefore verified mechanically in that run, and how
many there are is what the printed marked-Python figure in `quality` exists to
keep visible. A failure files its own issue, separate from the divergence one
and deduped on the title, because a wrong line number in a comment and a model
that has drifted from the reference have different readers and different
repairs.

## Prose-shape gate

`npm run check:prose-shape` (`scripts/check-prose-shape.mjs`, in the CI `quality`
job beside `check:line-citations`) measures the shape of the ragged edge in
hand-wrapped Markdown. Nothing else in the job reads prose shape at all:
`.prettierignore` carries `**/*.md`, and removing that line changes nothing here,
because `.prettierrc` sets no `proseWrap` and the default is `preserve` —
Prettier does not reflow prose. The defect that motivated it is a line a rebase
conflict left at 41 columns in the middle of a sentence, inside a block whose
longest line is 79. A max-column check cannot see that by construction: the line
is too **short**, not too long.

A line is **ragged** when all five hold: (a) it is inside a block — a maximal run
of prose lines, broken by a blank line, a heading, a table row, a blockquote, a
`---` rule, a list-item start, and a fence, whose contents are not scanned at
all; (b) it is not the block's last line; (c) it is at least **20 columns**
shorter than the longest line in its own block; (d) it does not end in `.`, `:`,
`;`, `!` or `?`; and (e) a greedy wrapper could have appended the first token of
the next line, i.e. `len + 1 + token <= blockMax`.

**(e) is what keeps the rest honest, and it arrived after the population was
measured.** The first run reported 14 lines and claimed no false positives.
Asking _why_ each line was short showed that 8 of the 14 were short only because
the next thing in the paragraph was an unbreakable backticked path — the shape
every greedy wrapper produces, reported as a defect. The rule is content-free:
two lengths and a space, with no knowledge of citations, URLs or any other
content class. Adding it after the count was known is recorded rather than waved
through, on the argument that it moves no threshold (the deficit is still 20) and
that it moves the count in the unflattering direction.

The count is **pinned exactly**, following `UNCHECKABLE_PIN` rather than
`SUSPICIOUS_LANDING_PIN`, and the choice is about the instruction the pin
carries to whoever next reds it. It is not the instruction a _new_ member gets —
there both pins say the same thing, _repair what you just added_: a new ragged
line reds the build and the fix is to rewrap the line you just wrote, exactly as
the fix for a new uncheckable anchor is to spell its path out rather than raise
the number. What differs is what the members already under the pin are, and so
which way the number is allowed to move. Every landing under
`SUSPICIOUS_LANDING_PIN` is a deliberate exception that carries its own written
argument, so that pin only ever rises, by what a change adds, and each rise is
paid for by making that argument. Every line under this one is a real defect
left unrepaired, and most of them sit in `docs/testing.md`, where rewrapping
one reflows the file and renumbers the very anchors the gate above pins — so
this pin _bounds a known blindness_, and it moves one way only: down, when one
of those lines is genuinely repaired.
**Never re-pin to clear a red.** A number moved to match whatever the tree
happens to say measures nothing at all.

**What it does not police.** It is **vacuous on prose that is not hand-wrapped**.
Several pages put one long line per paragraph, so the block holds a single line,
clause (b) exempts it, and nothing is measured however long that line is. That is
accepted rather than fixed, because the predicate reads the shape of a wrap and a
file nobody wrapped has no shape to read. The consequence is the one worth
writing down: **silence here is not coverage**, and a page that drifts from
wrapped to unwrapped prose leaves the measured population without redding
anything. It is likewise silent inside fenced blocks, raw HTML blocks and YAML
front matter, and it has no opinion on agent-instruction Markdown under
`.claude/`, `.gemini/` and `.github/agents/` — machine-read files with a
different audience and a different shape, excluded on that ground and not on a
hit count.

**What it over-reports.** Clause (c) measures the deficit against `blockMax`, so
one line a wrapper could not break — a bare URL, a long backticked path — raises
the bar for every other line in the same paragraph. A six-line paragraph wrapped
at 76-77 columns around a 103-column link reports four hits, none of them a
defect, and the failure text's advice to rewrap the paragraph is wrong for all
four. A URL alone on its line reports three, not four: clause (e) pardons the
line before it as well, and the fourth hit needs a short word ahead of the URL.
Nothing on this tree is close: the widest block the predicate examines is 88
columns and only two exceed 84. Blocks of one line run far wider — there is an
8572-column paragraph in `docs/syncplay.md` — but `raggedLines` skips a block
shorter than two lines outright, so the multi-line figure is the one to compare
against. It is a latent class, named here rather than discovered by whoever
first writes a long link. Narrowing `blockMax` to ignore a line no wrapper could
have broken is a **predicate change**, and this gate's own rule is that a
threshold does not move once the count is known — so it belongs in its own
issue with its own measurement, not in the PR that first measured the count.

`test/check-prose-shape.test.ts` drives `analyze()` over synthetic corpora rather
than the real tree, for the reason the citation tests give: the real counts are
the pin itself. The motivating 41-column line is frozen there as a corpus string,
copied verbatim, because the widths **are** the fixture. One block there does
read this page (#464), and the reason above still holds of it: it checks that the
pin's prose restatement — the paragraph immediately above **What it does not
police.** — opens exactly once and does not spell `RAGGED_PIN`'s own value. That
last is narrower than "states no figure": a deficit or a column count written
there passes, deliberately, because this section measures its own population in
prose. It compares the page with the constant and never with a count taken off
the tree.

## Evidence retention

Some findings are settled by a capture rather than by a test: two instrumented
app instances against a real server, a driver, and a run directory of records.
Those runs are not reproducible on demand and their artifacts do not survive —
the five-run campaign behind #348's root cause was written up in a comment and
its run trees, instrumentation patch, harness scripts and sha256 manifest were
all gone by the time the fix was written, wiped with the scratchpad that held
them. The issue-body retention rule that used to cover this is retired; these
four rules replace it.

1. **The posted comment is the record.** Anything not published at post time is
   deemed destroyed at post time and may not be cited by a later step. A claim
   whose support lives only in a run directory is a claim with no support the
   moment that directory is gone, and the failure is silent: the prose still
   reads as evidence. Write the report so that it stands alone, and where it
   cannot, say so in it — "run 5's per-record sequence is not quoted because the
   comment summarises it in prose" is a usable disclosure; a reconstruction from
   the mechanism is not.
2. **Publish every run verbatim, not a representative one.** Selecting the run
   that reproduces discards the denominator, and the denominator is the claim:
   "4 of 5" and "the one we kept" are different findings. Verbatim means the
   record lines with their numbers and clocks, not a paraphrase of what they
   showed.
3. **The rig goes on an `evidence/<issue>-<step>` branch, never a scratchpad.**
   Push the instrumentation patch, the driver, the clock anchoring and the
   environment setup from the instrumented checkout and link the branch from the
   report. Such a branch is never opened as a PR, so it costs zero CI and never
   merges — and rebuilding a rig from scratch is the real cost an artifact loss
   imposes, not the records themselves.
4. **This section is the rule's home.** It lives in a file under `docs/`, on
   purpose: the rules in this repo that hold are the ones with a file behind
   them, and a retention rule kept in an issue body is subject to exactly the
   loss it exists to prevent.

## The 6.0.21 goldens and the tracker fakes

Epic #688 (AniList and MyAnimeList) promises that a Shikimori-only user sees no
change: not to store keys, values or shapes, to userData files or the drive
format, nor to sync, merge, queue, auto-download or Prepare for offline. #689
backs that with goldens captured from 6.0.21 before any refactor, which every
later slice keeps green.

- **The session** (`test/helpers/golden-session.ts`) is one scripted
  Shikimori-only PC: the real `createStorageService` over `STORE_DEFAULTS` in a
  temp `cwd` (so `config.json` is the real file), the real Shikimori sync
  service and IPC router, the export, the attached-library service, the merge
  runner, all six Prepare for offline steps and the auto-downloader, wired as
  `src/main/index.ts` wires them. Since #693 it also runs `index.ts`'s
  per-tracker rates registration over a disconnected AniList and MyAnimeList
  instance (`test/helpers/generic-tracker.ts`), so a rates step that joins a
  run while its tracker is disconnected reds the Prepare golden on the extra
  row. It signs in as A, marks an episode watched online, subscribes to
  auto-download, exports With metadata, attaches the drive, runs Prepare for
  offline and one auto-download tick, goes Work offline and edits a rate and
  marks another episode (both queue), lets the owner's other PC edit the
  drive, runs a merge (one pending raise, one conflict), and signs in as B
  through `SHIKIMORI_EXCHANGE_CODE` (A's queue parks). The network is
  `test/helpers/golden-shikimori.ts`, which puts A's rows on
  `fake-shikimori.ts`'s `server`, and a stub smotret; the test blocks `fetch`,
  so an unmocked call fails rather than leaving the machine.
- **Determinism.** `Date` is faked and set at each step; real timers still run,
  so the driver polls on them rather than with `vi.waitFor`, which under fake
  timers advances the faked clock by its interval on every retry. `installId`
  (through `ensureInstallId(store, generate)`), the library and job ids, the run
  ids and the Prepare run id come from fixed generators, credentials are the
  `fake-access-token` / `fake-refresh-token` stand-ins, and the temp root is
  written as `<root>`.
- **The captures** are frozen in `test/fixtures/golden-6.0.21/` (in
  `.prettierignore`): `config.json`, `sync-pending/`, `sync-state/conflicts.json`
  and `sync-log/*.jsonl`, the drive's v1 manifest/state pair, the Prepare run's
  step list and results (#693, T2c, asserts it), and the auto-download tick's
  result, broadcasts and queued downloads (#706, T11a). A slice never
  regenerates them.
- **Comparison** (`test/helpers/golden-compare.ts`) masks timestamps and
  `appVersion` by explicit field name and path only. userData JSON compares as
  parsed values; the drive pair compares as bytes after masking (#713, T13a,
  needs v1 byte identity). A self-check fails on a mask that masks nothing in
  the golden. A new top-level `config.json` key passes only when it is listed in
  `GOLDEN_NEW_KEYS` (`test/helpers/golden-allow-list.ts`) and holds the default
  listed there; #689 lists none, and T1 adds its tracker keys. The list may
  hold only keys the golden lacks: an existing key on it would drop out of the
  comparison on both sides, so the golden test fails on one.
- **Sensitivity**, each proved red at #689: an extra field on the queue entry
  `queueRate` builds (`services/trackers/shikimori-primary.ts:225`, moved out
  of `ipc/shikimori.ipc.ts` by #692), a renamed `shikimori-rates`
  step id or label, one changed byte in the manifest the v1 writer emits, and a
  new `STORE_DEFAULTS` key without the allow-list.
- **The T4b replies** (#698). 6.0.21's session doesn't capture the
  `home:get-continue-watching` or `search:local` replies, so T4b recorded them
  itself, in its first commit and against the unmodified readers:
  `test/ipc/t4b-golden.test.ts` replays both routers over the fixed profile in
  `test/fixtures/t4b-golden/store.json` (in `.prettierignore`), with the legacy
  rows (no `target_id`, a null one, no `updated_at`, an unparseable one and the
  epoch), a fixed `Date.now()` and a stubbed `smotretApi.getAnime`, and compares
  the replies' `JSON.stringify` with the recorded bytes. `T4B_GOLDEN_RECORD=1`
  rewrites them; no later commit does. Proved red on feeding the entry's `malId`
  into continue-watching's joins, on putting the codec's `original` poster first,
  on `?? Date.now()` for a next-up clock and on dropping the reader's `native`.
- **The `STORE_DEFAULTS` dump.** `STORE_DEFAULTS` moved out of
  `src/main/index.ts` into `src/main/store/defaults.ts` so the session can open
  the real store (`index.ts` boots the app when imported). A golden captured
  after the move can't show the move itself changed nothing, so
  `test/store/defaults.test.ts` deep-equals every key against
  `test/fixtures/store-defaults-6.0.21.json`, a dump taken on the pre-move
  commit by evaluating the literal cut from `src/main/index.ts`, and refuses a
  key outside the dump and the allow-list.
- **`test/helpers/fake-tracker.ts`** is an in-memory `TrackerProvider` with
  Shikimori, AniList and MyAnimeList personalities, for failure isolation before
  any real AniList or MAL client exists (#692 and #693 need the second
  provider). Each has its own rows, its own session from `auth()`, error
  injection by class (`fail(reply, { member, times })`) and a record of every
  `upsertEntry` call with its session. AniList has its own ids mapped from MAL
  ids with one unmapped title, raw `POINT_100` scores, a 200 that carries
  `errors`, a 401 and a 403 (the API is down: `rate-limit`). MAL has the 400
  "Invalid client id", a `forbidden` 403 (`config`) and a "DoS detected" 403
  (`rate-limit`). Those replies encode the epic's documented behaviour only;
  #702 (T6) and #703 (T7) replace them with captured fixtures.
  `fake-shikimori.ts` stays as it is: a module-level `vi.mock` fake that
  imports nothing from `src/`. `test/helpers/generic-tracker.ts` (#693) builds
  an AniList or MyAnimeList generic sync instance over `fake-tracker.ts` with a
  plain rate cache, for tests that need a second tracker beside Shikimori's real one:
  `test/integration/tracker-drains.test.ts` (one tracker's expired session, 401
  or synchronous throw never stops another's drain at boot or on the online
  edge), the AniList case of `offline-kickoff.test.ts`, and the Prepare rows.
- **AniList's fixture server** (`test/helpers/anilist-server.ts`, #703)
  replaces `globalThis.fetch`, so AniList's real client, host limiter,
  `fetchWithTimeout` and provider run end to end, and records every request's
  operation name, variables and token. Every reply carries a rate-limit header
  of 60000 a minute, so the limiter's spacing doesn't pace a real-timer test.
  `createAniListServer(route)` answers from the JSON bodies under
  `test/fixtures/anilist/` (the fixture-replay tests in
  `test/api-clients/anilist.test.ts`); `createAniListWorld` is a stateful fake
  account on top of it (the id map, the list, `MediaList`, `SaveMediaListEntry`
  stored at the user's score-format step, `DeleteMediaListEntry`, and
  per-operation error injection) for the drain, primary-branch, Prepare and
  online-edge tests. `createTestAniList` builds the provider on its own
  limiter with a real vault over the fake safeStorage.
  The fixtures are built from AniList's documented shapes and the epic's live
  probe of an expired token. `invalid-token-400.json` has the revoked-token
  shape #734's real-account check observed on 2026-11-27 (HTTP 400,
  `errors[0] = {status: 400, message: "Invalid token"}`); the truncated-paste
  shape is still unverified ([Trackers](trackers.md#verify-tasks-still-open)).
- **`ANIME_DL_ANILIST_ORIGIN`** points AniList's GraphQL client at a stub
  server in an unpackaged build, like `ANIME_DL_SHIKIMORI_ORIGIN`; packaged
  builds ignore it (`lib/api-bases.ts`).

## Coverage thresholds

`test:coverage` enforces **per-glob** floors (in `vitest.config.ts`) on the
seams Phase 7 covers — `src/shared`, `src/main/lib`, `src/main/store`, the
unit-tested `src/main/services/*` (`src/main/services/prepare-offline` among
them, with its deps builder `wiring.ts`, since `index.ts` is excluded),
`src/renderer/src/stores`, and `src/renderer/src/composables`. A single global
number isn't used: it would be dominated by the `.vue` components and
`main/ipc` routers that are out of scope for unit testing. Floors sit a few
points below current coverage so churn doesn't flake CI; raise them in
follow-ups as coverage climbs. The CI `quality` job runs `test:coverage` (not
plain `test`) so a threshold regression fails the PR.

Two entries name a **single file** rather than a directory (#361). With
`perFile: false` every glob is an aggregate, and an aggregate is exactly what a
large, high-coverage file can sink into unnoticed: `src/main/syncplay.ts` — the
biggest and most defect-dense file in the project — matched no glob at all, so
it was measured and never gated, and `use-syncplay-client.ts` sat inside the
55% `composables/**` number with room to fall a long way before anything
noticed. A one-file glob is its own aggregate. Measured at #361:
`src/main/syncplay.ts` 98.49% statements/lines, floored at 88;
`src/renderer/src/composables/use-syncplay-client.ts` 97.15%, floored at 87 —
both inside the ~7–13 point margin the other floors use. The single-file globs
**overlap** the directory ones rather than carving out of them, so
`use-syncplay-client.ts` still counts into the composables aggregate too and
the tighter of the two floors is what binds.

The figures "at #361", "at #659", "at #689" and "at #691" were measured on Vitest 3.
Vitest 5 maps V8 coverage differently and reports lower numbers for the same
tests, so some margins are thin: on 5.1.2, statements are 95.64% for
`src/main/syncplay.ts` (floor 88), 96.00% for `services/mp4-stats/**` (floor 95)
and 89.45% for `services/shikimori-sync/**` (floor 85).

`src/main/services/trackers/**` (#691) is the generic tracker sync service. The
Shikimori drain moved there from `src/main/services/shikimori-sync/**`, and the
65 floor moved with it (measured 99.51% at #691). What stays in
`services/shikimori-sync/**` is the Shikimori wrapper and its extras (the
details prefetch, the snapshots, the recommendations cache): measured 91.61% at
#691, floored at 85.

`src/main/trackers/**` (#689) is the tracker seam: measured 100%
statements/lines at #689, floored at 92. `types.ts` has no statements, so the
aggregate is the adapter, the classifiers and the score helpers. Its provider
subdirectories fill in over epic #688, and a glob that matches **no files
passes**: measured on Vitest 5.1.2, a `{ statements: 90, lines: 90 }` threshold
on a glob with no files exits 0. The control is a glob that matches a file below
its floor, which fails with `does not meet … threshold`. The re-check after a
Vitest bump, in one line: with `thresholds` set to only `'src/main/shikimori.ts':
{ statements: 90, lines: 90 }`, `npx vitest run test/trackers/errors.test.ts
--coverage` must fail with `Coverage for statements (0%) does not meet
"src/main/shikimori.ts" threshold (90%)`, and the same run with
`'src/main/no-such-provider/**'` in its place must exit 0.

## Real-ffmpeg tests

Fake-ffmpeg shell stubs (`test/streaming/streaming-service.test.ts`) pin
argument shapes, but cannot model what ffmpeg does with them — #556 shipped
because an output `-t` next to `-copyts` empties the probe, which no stub can
see. `test/streaming/seek-anchor-real-ffmpeg.test.ts` runs the real binary: it
builds a 100 s, 64×36 synthetic MKV (H.264 with B-frames, AAC, ASS) in about
a second, runs the production live mux, matches the run's first packet back to
the source by MD5, and asserts `probeSeekAnchor` equals that ground truth for
stream-copy and transcode-with-copied-audio, before and past 60 s.

The audio is noise and not a steady tone, because equal packets can't be traced
back. An HEVC copy of the same pictures covers the `-tag:v hvc1` path.

The six test files that need a real ffmpeg take it from
`test/helpers/real-ffmpeg.ts`. The one on `PATH` makes the test files and reads
the results; the app's commands run with the one in `APP_FFMPEG_DIR`, when that is
set. The `windows-ffmpeg` job in `check.yml` uses this (#848):
`scripts/ci-install-ffmpeg-win.mjs` installs the full 6.1 build and the app's own,
the latter from the app's manifest.

Locally the file skips when `ffmpeg` with libx264 is not on `PATH`. With `CI`
set it fails instead, and the `quality` job installs the app's own pinned
static ffmpeg (CI system setup, below) before `npm run test:coverage`.

`test/streaming/h264-encoder-idr.test.ts` (#639) follows the same pattern. For
each H.264 transcode candidate whose own dry run succeeds on the machine, it
encodes 3 s of `testsrc` through the live fMP4 mux and asserts no stretch of
the stream runs more than 1 s + 1 frame past a key packet. CI's pinned build
has no hardware encoder, so only libx264 runs there; on an NVIDIA machine the
`h264_nvenc` case is the one that catches a missing `-forced-idr`.

`test/streaming/keyframe-tracker-real-ffmpeg.test.ts` (#653) follows it too. It
builds a 200 s MKV with keyframes every 10 s except a 120 s GOP from 30 to 150,
runs the production live mux (stream copy from 0 and seeked into the gap,
libx264 transcode from 0 and seeked), feeds the run's real stdout batches
through the renderer's `fmp4-keyframe-tracker.ts` with the probed
`timestampOffset`, and compares the result with ffprobe's keyframes of the same
output: the same count, and each entry at least half a frame below where the
SourceBuffer labels that keyframe. The transcode cases are the ones that red if
the tracker stops subtracting a frame, because libx264 `ultrafast` writes no
composition offsets. The composable tests use a committed capture instead,
`test/fixtures/fmp4/long-gop-copy.mp4` (~37 KB), regenerated by the script
beside it; they assert keyframe times only, never bytes, so a newer ffmpeg can
rewrite it.

`e2e/mkv-seek-sub-sync.spec.ts` (#557) checks the same bug class on screen:
that Chromium's MSE and the SubtitlesOctopus clock (`video.currentTime +
timeOffset`) honour the offset, so the picture and the rendered subtitles agree
after a seek outside the buffer. `e2e/helpers/tick-fixture.ts` builds a 150 s,
640×360 MKV (H.264 `-bf 2 -g 96 -keyint_min 96 -sc_threshold 0`, AAC, embedded
ASS) with `ffmpeg` into `os.tmpdir()`, in about 5 s on 4 cores; no media is
checked in. The picture's top band and the ASS track's bottom band both carry
`floor(t / 0.5)` as 9 bits after an always-white sentinel block, and in the ASS
the sentinel is part of each tick's own `{\p1}` drawing. Before launch the
helper asserts that the target T = 82.75 s is at least 1 s after its keyframe K
and that K's DTS is past 60 s, without which #556 would not fire, and decodes
an ffmpeg grab at T.

The spec launches through `e2e/helpers/profile.ts` (both ffmpeg binaries
linked into the asserted `userData`), waits for `ffmpegCheck()`, opens
the file through `__openTestPlayer` with `subtitleContent: ''`, and asserts a
`blob:` source. It pauses, waits 500 ms, seeks to 82.75, and fails loudly
unless the seek left the buffer: `buffered.start(0) >= 79.9`, or the
`unbuffered seek` console line. It then reads both bands with
`drawImage`/`getImageData` from `<video>` and `.libassjs-canvas`, not from a
screenshot, which the paused controls' gradient covers. Once three reads repeat
it asserts both sentinels are white, the subtitle code is 165, and only then
that the video code equals it. With #556's fix reverted the picture reads 160.

A second case (#560) runs the same steps on a 100 s fixture whose audio lands
~0.38 s before every keyframe (the video's DTS shifted by `setts`) and runs 2 s
past the picture, with T = 82.6. Anchored on the video instead of the audio
landing, the picture reads 164 and `buffered` ends ~0.3 s past the audio.
After the band check it compares the end of `buffered` with the file's audio
end (`audioEnd()`, ffprobe's last packet) and fails when they are 5 ms or more
apart. That comparison is the #560 guard. Before `endOfStream()` the range is
the intersection of the tracks and ends with the picture at 100.02, so the
spec waits for the call itself (#604). Before opening the player it wraps
`MediaSource.prototype.addSourceBuffer`, `MediaSource.prototype.endOfStream`
and `SourceBuffer.prototype.appendBuffer` in the page and records each call's
time and the source's `readyState` (the `addSourceBuffer` wrap maps each
SourceBuffer to its MediaSource), and whether an `endOfStream()` threw. It
marks the seek in the same timeline and waits up to 20 s for an
`endOfStream()` after the seek that did not throw, with no append after it.
The `buffered after EOS` annotation carries the timeline from the seek on
(append runs folded into one entry), so a red run shows whether the call never
came, threw, or was followed by an append that re-opened the source. The
intermittent local reds (#604) were the first kind: all of the run's appends
landed and `endOfStream()` was never called, because the seeked run's
`player:stream-end` reached the renderer before the `player:stream-seek`
reply, which then cleared it. That was a player race, not a spec timing
problem, and #607 fixed it in main: a run's end is now held until
`player:stream-start` has flushed the prelude (see `docs/player.md`). A red
run reading `endOfStream was never called after the seek` whose timeline has
no `endOfStream` entry at all means that hold has regressed, so start from
#607 rather than from the spec. The same message also covers a call followed
by an append, which the timeline shows as an `appendBuffer` after the
`endOfStream`. Before the player opens, the spec calls `endOfStream()` on a
closed MediaSource and asserts the wrapper records it as thrown, then drops
that entry.

Each case also records how long each phase took (`build`: the cached fixture
plus the pre-launch ffmpeg checks; `launch`; `ready`: `ffmpegCheck()` and the
player's first frame; `settle`: the pause, the seek and its settle; `reads`;
`eos`) as `phase <name> ms` annotations, and prints each one as it ends,
because the local `list` reporter shows stdout but not annotations and a case
that times out never reaches a summary. Under 48 busy loops on 24 cores (load
about 50, 30 runs) the slowest phase was `reads` at 6.7 s and the slowest case
32 s, 20 s of it the EOS wait on a red run, so the 120 s budget is unchanged;
the one 120 s timeout seen locally was at load 46 with other work running.

It is tagged `@mkv-sync`. The `quality` job's shared e2e step leaves it out
with `--grep-invert`, a blocking `--grep @mkv-sync --list` step fails when the
tag selects nothing, and the spec runs in its own `continue-on-error` step
until it has a run of green results. All three read the tag from the job's
`MKV_SYNC_TAG`. Locally it skips when `ffmpeg` with libx264 is not on `PATH`;
with `CI` set it fails instead.

```bash
npm run build && xvfb-run -a npx playwright test --grep @mkv-sync
```

`e2e/long-gop-eviction.spec.ts` (#653) carries the same tag and so runs in the
same step. It builds a 200 s, 320×180 MKV with one 120 s GOP (keyframes `0, 10,
20, 30, 150, …, 190`), opens it through `__openTestPlayer` with prefetch off
and both API clients pointed at a closed port, and wraps
`SourceBuffer.prototype.remove` to record each removal with `buffered` before
it. Two cases seek to 100 (one paused first, which respawns onto the keyframe
at 30; one while playing, where the old run covers 100 inside the debounce) and
require `currentTime` past 120 within 25 s; a third plays from 0 at 4× and
requires it past 160 within 60 s. On the pre-#653 eviction each one froze: the
respawn case at 100 after `remove(30, 70)`, the playing case at ~110 after
`remove(0, t − 30)`, the 4× case at ~75 after `remove(0, 32.4)`, all three
with the buffer at `[150, …]`.

## libmpv's native tests

`native/mpv` has its own tests, run by the Windows leg of `check.yml` and not by Vitest: `cargo test` checks the shared textures against a real second process, and `node --test` checks the module as JavaScript sees it. [libmpv](mpv.md#tests) says how to run them. `npm run test:e2e:mpv` (`e2e-mpv/`, `mpv-e2e.yml`, nightly and in pull requests that touch mpv) plays real files in the built app on Windows. What needs no Windows is in Vitest: `test/mpv-host/`, `test/mpv-host-isolation.test.ts`, `test/check-packaged-mpv.test.ts` and `test/mpv-workflows.test.ts`.

## CI system setup

`quality` and the three `syncplay-e2e` shards need real ffmpeg, the Electron
runtime libraries and `xvfb`, and on the normal path none of it comes from apt
(#591). Both jobs used to `apt-get install` all of it, and a crawling Azure
mirror held single jobs for up to 44 minutes; one shard's suite was cancelled
by the job's 60-minute limit with no test failed.

`scripts/ci-install-ffmpeg.sh` installs the build the app itself downloads on
Linux x64: `ffbinaries-prebuilt` v6.1, johnvansickle's `6.1-static`. It fetches
both zips from GitHub's release CDN with `curl --retry 5 --speed-limit 100000
--speed-time 30`, which aborts a crawl the way apt cannot, and checks them
against pinned sha256s; the release is not immutable, so the pins are the only
integrity check. It installs `ffmpeg` and `ffprobe` into `/usr/local/bin`,
ahead of `/usr/bin` on the runner's `PATH`, and fails unless both names
resolve there and the encoder list has libx264. There is no cache: each zip
takes about 1.5 s, and a PR-scoped cache is not shared between PRs. A version
bump changes the `linux-64` entry of `src/main/ffmpeg-manifest.ts` and both URLs
and pins in the script together.

`scripts/ci-electron-libs.sh` checks nine packages by their installed t64
names (`xvfb libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libgtk-3-0t64
libgbm1 libasound2t64 libxshmfence1 libdrm2`), reading each one's
arch-qualified `dpkg-query` status, which must be `ii`. The runner image ships
all nine, so it normally makes no apt call. Only when one is missing does it
fall back to apt, in three attempts. Each rewrites `/etc/apt/apt-mirrors.txt`
(the image reads its mirrors through `mirror+file:`, and apt moves to the next
one only on a failure, never on a crawl), then runs `update` under a 60 s
`timeout` and a `--download-only` install under 150 s, so a kill never lands
inside dpkg. The final install runs from the downloaded set, and if every
attempt fails the step fails with `::error`. It overrides no `Acquire::`
setting: the image's own `zz-retries` (one retry, 15 s timeout) fails over
faster than a higher count would.

Each script runs in its own step with a budget, 5 minutes for ffmpeg and 12 for
the libraries (three timed attempts fit in about 11), so a stall fails as setup
rather than eating the suite's time; `quality` itself has a 25-minute limit.
`test/ci-setup-workflow.test.ts` holds all of this from `quality`: no apt
`ffmpeg`, the URLs and pins equal to the app's manifest, the nine names, the
timed fallback and the budgets. It also runs the library script against stub
`sudo`, `dpkg-query`, `timeout` and `apt-get` binaries, so the rotation and the
hard failure are exercised without touching apt.

## Syncplay interaction suite

```bash
npm run test:e2e:syncplay  # two built instances on a real Syncplay server; needs SYNCPLAY_SERVER_BIN
```

#489 turned a manual two-instance run into a permanent suite. Three
timing-dependent two-person bugs (#486 stale position after next, #487 double
next, #488 an in-flight seek undone) were found by that run, and each sat in a
gap the fixtures above did not sweep. The suite has two tiers, split by cost.

**Tier 1** is ordinary `test/services/` files on the two-peer harness, so it
runs in `quality` on every PR. Each sweeps the timing axis its bug lives on
(press gap, landing time, heartbeat phase, leg latency) and pins the result
cell for cell. A row marked ✗ pins the broken behaviour **as it is on main**,
with a header naming the issue; the fix PR rewrites that table rather than
deleting the file, so the sweep that proved the bug proves the fix.

**Tier 2** (`e2e-syncplay/`, `playwright.syncplay.config.ts`) drives two built
app instances in one room on a real Syncplay 1.7.6 server, playing generated
fixture videos from a local server that slows every byte-range request. It is
a separate top-level directory with its own config, the layout `conformance/`
uses, so `npm run test:e2e` (`testDir: './e2e'`) can never collect it. The
config sets `retries: 0`, because a row's verdict is a count over N timed
runs; setup steps retry inside the helpers instead. A ✗ row asserts only
`bad ≥ 1` at its N (proof the rig can see the bug), since the rates measured
on real streams do not carry over to synthetic delays; the exact pins are
Tier 1's. A non-✗ row asserts `bad == 0` over its scoreable runs.

The rig changes nothing in `src/`. `player:get-stream-url` and
`player:find-local-file` are swapped from the Playwright side with
`app.evaluate()` (`ipcMain.removeHandler` + `ipcMain.handle`) in
`e2e-syncplay/helpers/duo.ts`, and the player is opened with a synthetic
`allEpisodes` / `translations` payload, so nothing reaches the network and
the hook is inert in a shipped build by construction. The server is booted
through `conformance/helpers/real-server.ts` with readiness **on** (the
conformance suite passes it off; `serverArgs()` takes it as a parameter and
`test/conformance-harness.test.ts` pins both defaults). The fixtures are four
~24-minute still-image episodes at 720p and 360p plus one MKV, generated by
`npm run gen:syncplay-fixtures` into the gitignored `e2e-syncplay/.fixtures/`
(the specs generate them on first use); `e2e-syncplay/helpers/fixtures.ts`
holds the translation-id → file map, two translations per episode. One more
file, `ep1-720-longer.mp4`, is episode 1 five seconds longer, served only
behind `LONGER_CUT`'s own translation id for E7c (#541); the 360p variants keep
their episode's length, which the quality-switch rows depend on.
Each app instance launches through `e2e/helpers/profile.ts` (#562) on its own
temp profile, passed as `--user-data-dir` and asserted as the app's `userData`.
It is seeded muted, with ffmpeg linked from `PATH` and fpcalc stubbed, and the
launch fails if a first-launch download starts anyway (`assertNoDownloads`).

Every row writes per-run records to `test-results/syncplay-traces/<row>.jsonl`;
aggregate them with `jq`, never read them raw. The workflow
(`.github/workflows/syncplay-e2e.yml`) runs nightly, on dispatch and on PRs
touching the Syncplay client, and is `continue-on-error` until the non-✗ rows
have five green nightlies in a row. `test/syncplay-e2e-workflow.test.ts`
holds the layout, the pin, the `pipefail` step and the sharding below from
`quality`.

The workflow shards the suite across three runners, one worker each (#530).
The config sets `fullyParallel: true`, so `--shard=N/3` splits by test rather
than by file. Playwright cuts the ordered test list into contiguous slices; it
does not deal tests round-robin. With today's nineteen tests the slices no
longer fall on the file boundaries: shard 1 runs all of `episode.spec.ts` (E1 /
E6, E2, E5, E7, E7s, E7b, E7c), shard 2 the head of `pause.spec.ts` (P1, P1b, P6,
P7, P7f, P6f), and shard 3 its tail (P8) and all of `seek.spec.ts` (S1 / S9,
S6, S10 / S11, S10c / S11c, S12). This is the only place the split is written
out; the workflow points here, so update it whenever a row is added or
reordered. A shard's slice prints without running anything:

```bash
npx playwright test --config playwright.syncplay.config.ts --shard=1/3 --list
```

The run step still goes through `npm run test:e2e:syncplay -- --shard=…`,
because the npm script is what adds `xvfb-run -a` around the run. The matrix
sets `fail-fast: false`, so one red shard does not cancel the others'
evidence. The speed-up comes from runners, not workers: P6f / P7f race a pause
against a switch 0–200 ms later and E7 times the countdown, and a second rig
on the same four vCPUs would turn their `bad` counts into a measure of CPU
contention. Do not raise `workers` without re-measuring those rows. Each
file's `beforeAll` boots one rig on every shard that runs a test from the file
(four in all while `pause.spec.ts` spans two shards), and again after a failed test
restarts the worker. `seatDuo` gives every test its own instances,
profiles and room on that rig, so no row depends on another having run first.

To read a run, start with the `merge-reports` job. Its job summary lists every
row's `[syncplay-e2e] … bad=…` line from all three shards in test order, and
its `playwright-report-syncplay` artifact is the merged HTML report, built by
`playwright merge-reports` from the `blob-report-N` artifact each shard uploads
on every outcome. A row's full output, including the per-run `bad:` reasons,
is in the log of the shard that ran it (`gh run view --log --job <id>`). A red
shard also uploads `syncplay-e2e-traces-N`, which holds `syncplay-e2e-N.log` and
its rows' JSONL traces.

Running Tier 2 locally needs a build, `ffmpeg` on `PATH`, `xvfb-run`, and the
server from the conformance provisioning line above:

```bash
npm run build
SYNCPLAY_SERVER_BIN=/path/to/venv/bin/syncplay-server npm run test:e2e:syncplay
SYNCPLAY_E2E_N=8 npm run test:e2e:syncplay -- -g E2   # one row, larger N
```

The row-to-file map. Rows the catalog lists that an older file already
covers are not redone:

| Rows | Tier 1 | Tier 2 |
| --- | --- | --- |
| E1, E2, E3, E5 position (#486, fixed by #493; Tier 1 pins one 900 ms-phase follow residual) | `syncplay-two-peer-next-episode.test.ts` | `episode.spec.ts` (E1, E6, E2's stale half; E1 / E6 split #497's saved-progress flash out with `resumeSplit`, pinned in `test/syncplay-e2e-stale-outcome.test.ts`) |
| E2 double advance (#487, fixed by #492; window moved to first frame + grace by #500; Tier 1 pins the swallowed presses, the component's grace-timer lifecycle is run from its own source in `player-lifecycle-scope.test.ts`) | `syncplay-two-peer-double-next.test.ts` | `episode.spec.ts` (E2's skip half, scored on `loadeddata` + `FOLLOW_GRACE_MS`) |
| E5 paused state: a paused room stays paused at 0 across Next/Prev (#496, fixed; Tier 1 pins the presser and follower orderings where the new element plays before a paused frame lands, the playing-room and pending-pause-hold controls, and a peer's Play before and after the consume, through a `live()` loop that models `canplay` and `timeupdate` and `PlayerView`'s registered `episode-start` play) | `syncplay-two-peer-episode-change.test.ts` (#496 block) | `episode.spec.ts` (E5: every scoreable run paused at ~0) |
| E7 end-of-episode auto-advance: both peers resume N+1 from 0 (#512, fixed; Tier 1 pins the one-sided end, the follower's resume hold, Cancel-is-local and both countdowns firing 0 / 500 ms apart through an `AutoAdvancer` that models `PlayerView`'s countdown, `goToEpisode` and the follow walk; the gap frame between a switch and the new element's first push is pinned per origin in `syncplay-file-change-seek.test.ts`) | `syncplay-two-peer-episode-change.test.ts` (#512 block) | `episode.spec.ts` (E7: even runs both countdowns fire, odd runs B cancels and follows; `bad == 0` over the episode, resumed from ~0, every seek `{0, paused: false}`, a seek count by `e7SeekVerdict` in `e2e-syncplay/helpers/score.ts`, pinned with the row's wiring in `test/syncplay-e2e-e7-seeks.test.ts` (#532: on even runs either countdown may win, so at most one seek per peer and at least one in total, both seeking being the both-press shape; on Cancel runs one from A and none from B), no outbound `paused: true` from a peer once it could have known about the seek, counted per peer by `rePausesAfterSeek` in the same file and pinned in `test/syncplay-e2e-repauses.test.ts` with the four rows' wiring in `test/syncplay-e2e-e7-seeks.test.ts` (#549: after the first advance seek that peer sent or received, in its own wire's order since `at` ties at ms resolution, never before the first one either peer sent, and from that first seek for a peer it never reached; a heartbeat that left before the peer received the other's seek still carried the room's end pause correctly; `roomRePaused` is recorded for triage, not scored), and a cancelling B's outgoing element never playing from 0) |
| E7s a peer the room pauses within a frame of its end, with no `ended`, still counts down after the other peer's Cancel (#528, fixed; the countdown is `PlayerView` state, so Tier 1 is a component test that runs the auto-advance block, `resetEpisodeTracking` and `goToEpisode`'s head from the SFC source: arms once at `duration - 0.001`, not at `duration - 5` or 0.2 s, not outside `ready`, one countdown with a late `ended`, a second after Cancel and a seek back, and a pull to N+1 clears it) | `test/renderer/components/player-auto-advance-pause.test.ts` | `episode.spec.ts` (E7s: B trails into the end and its room pause is moved to `duration - 0.001`, A cancels; `bad == 0` over B's countdown, the episode, resumed from ~0, one `{0, paused: false}` seek from B and none from A, no outbound `paused: true` from a peer once it could have known about that seek by E7's `rePausesAfterSeek` (#549), and A's outgoing element never playing from 0) |
| E7b a peer the room pauses 1.5 s or 10 s short of its end still counts down after the other peer's Cancel, with no out-of-file toast (#533, fixed; the room's end pause is `>= duration`, refused as out of file at any drift, so PlayerView also arms on the composable's `roomPausedAtEnd`. Tier 1 runs the real composable against a fake element with the lifted arming block on its `pause`: one arm and no toast at `duration` with the element 1.5 s and 10 s short and at `duration - 0.001`, no arm on a playing room plus a ready-gate pause or a mid-episode pause, no re-arm after Cancel, and none from a room report older than our last play; the composable cases pin the predicate's paused, `doSeek` and frame terms, the toast suppression and its unset receipt) | `test/renderer/components/player-auto-advance-pause.test.ts`, `use-syncplay-client.test.ts` (#533 block) | `episode.spec.ts` (E7b: B leads into the end after a 500 ms burst at 1.3× and is silently put 2 s or 10.5 s behind 0.1 s before it, A ends and cancels; scoreable only when B's recorded gap at the pause is in the lag's band and the end pause it received sat at or past its duration, the predicate `e7bMissReason` in `e2e-syncplay/helpers/score.ts` returns `null` for. #552: a room state crossing the window between the rewind and A's `ended` puts the two back together through the 3 s rule (A pulled back to B's report on CI, B pulled forward to the room locally), so after its `N` round-robin runs the row tops up any lag with no scoreable run, up to `E7B_TOPUP_CAP` = 4 extra runs per lag (`e7bNextLag`), with the band and `endPauseOver >= 0` unchanged; the summary line adds `topups=…` and each lag's scoreable runs and top-ups against the cap (`e7bTally`), so a staging that only scores on its last top-up reads as rot. Every run records `missReason` (`setup` / `no-gap` / `gap-below-band` / `gap-above-band` / `end-pause-in-file`), `aCorrected` / `bCorrected` (`corrected`: a seek over 3 s back on A or forward on B between the rewind and that peer's first `pause` / `ended`) and `rewindLeadMs`, the window itself; an unscoreable run keeps its trace like a bad one. The window is narrowed to 0.1 s / 500 ms (`E7B_REWIND_AT_S` / `E7B_BURST_MS`), which did not measurably cut the misses, so the top-up is what keeps the row scoreable. The helpers and the row's wiring are pinned in `test/syncplay-e2e-e7-seeks.test.ts`, the reason with CI run 40195588263's numbers; `bad == 0` over E7s's terms, re-pauses by `rePausesAfterSeek` (#549), plus no out-of-file toast on B and no B seek between the end pause and its advance) |
| E7c a peer on a longer cut of the episode still counts down after the shorter-cut peer ends and cancels (#541, fixed; the room pauses at the pauser's `duration`, inside the longer file, so neither our frame nor #533's room-at-our-end term holds, and `roomPausedAtEnd` also holds at the pauser's end per its roster row. Tier 1: the composable is true at the peer's `duration`, a ms short of it and on a `setBy` in another case with our `duration` 5 s longer, and false on a peer pause 5 s before its end, a row named for the previous episode, `setBy` not in the roster or null, a peer `duration: 0`, a row with no file, a `doSeek` frame and a playing room; the component arms once with no toast on the longer cut, not on a mid-episode peer pause or a previous-episode row, and the reverse, the longer peer ending past a shorter file, keeps #540's own-end arm) | `test/renderer/components/player-auto-advance-pause.test.ts`, `use-syncplay-client.test.ts` (#541 block) | `episode.spec.ts` (E7c: B opens episode 1 on `LONGER_CUT`, `ep1-720-longer.mp4`, 5 s longer behind a translation id of its own, A on the ordinary file, both in step; A ends and cancels; scoreable only when B was on the longer cut and the end pause reached it 4–6 s short of its end; `bad == 0` over E7s's terms, re-pauses by `rePausesAfterSeek` (#549: the CI run 40147417184 run 3 that scored bad on A's heartbeat 1 ms after B's seek and before A received it now counts none), plus no out-of-file toast on B. With #540's composable both runs were bad: no countdown on B and the room stuck on episode 1) |
| A peer's pause, play or seek at the old position crossing the presser's file-change seek converges at 0 on the new episode (#502, fixed). Not a catalog row; Tier 1 is the guard. Ordering A (the server took the old-file frame last) keeps its `paused` at 0 with one corrective seek, ordering B (our seek last) drops the frame and ends on our seek's state, for `'local'` and `'auto-advance'`, from a playing and a paused room, plus the same-episode control (unchanged, paused at ~304), a joiner link slower than the host's bind gap, the near-0 frames left on #494's path, and the joiner's follow driven explicitly. The unit cases pin the marker, the roster gate, a vanilla setter, a three-peer room, a stopped-short follower (`followShortOf`, #506) and every clear. For the gate to be reachable here the modelled server's `List` renders the stored file's `features`, as the reference's does (`protocols.py:695` ("watcher.getFile() if watcher.getFile() else {}")); before #502 every `List` dropped `animeDlAppMeta` | `syncplay-two-peer-ignore-counters.test.ts` (#486 block), `syncplay-file-change-seek.test.ts` (#502 block) | — (the PR records a scratch real-server run) |
| S1, S2, S9 (#488, fixed by #491; Tier 1 pins #491's 900 ms crossing cell) | `syncplay-seek-revert.test.ts` | `seek.spec.ts` (S1, S9) |
| S6 | — | `seek.spec.ts` |
| S10, S11, S10c, S11c: a seek-bar scrub on one peer and a Play/Pause press on the other, 3 ms before to 5 ms after it, in both directions (#524). `SYNCPLAY_E2E_N` is the per-bucket, per-direction N, default 4. S10 is drift (both paused, more than `ECHO_SEEK_EPSILON_S` apart) and S11 a lost pause, both read by `scrubPauseVerdict` in `e2e-syncplay/helpers/score.ts`, which also names the scrubber frame the server resumed the room on (replayed in `test/syncplay-e2e-scrub-pause.test.ts`). S10 / S11 scrub 30 s, past `SEEK_REASSERT_TOLERANCE_S`; S10c / S11c are the control, a 2 s scrub with no #252 re-assert hop, and assert that no run sends one. S10 was ✗ until #524's pause-edge snap and asserts `bad == 0`. S10c asserts plain `bad == 0` too, with no carve-out since [#537](https://github.com/mikkerlo/anime-downloader/issues/537): its last drifted shape, a scrub that crossed the pause (`seekCrossed`), was never re-asserted (`reasserts == 0`) and met the pause while still loading (`pauseInFlight`), now lands on the pauser's frame, because main hands that converged-tick pause over unrewritten and the #488 hold (`isUserSeekInFlight()`) lets a pause edge 0.5–3 s from the in-flight target through, since [#544](https://github.com/mikkerlo/anime-downloader/issues/544) only on the frame main flags `crossedOurChange`. The uncrossed runs, where main acked the pause before the scrub left and the server took the scrub, stay held on the scrub's target; with 2b's keep under #537's unflagged release they drifted 12 of 40 in #535's run. The shape is still counted on its own `S10c crossed, in flight, never re-asserted (#537)` line, and the recorded run is replayed in `test/syncplay-e2e-scrub-pause.test.ts`. S11 was ✗ until [#535](https://github.com/mikkerlo/anime-downloader/issues/535) kept the scrubber's #252 re-assert (2a, crossed) from claiming the pre-flip `paused` while the pause is in flight. The residual the scrubber's own seek resumed (2b, uncrossed, about 1 in 64) went when #544 kept the marker through that seek. It now fails on a lost pause any scrubber frame resumed, the re-assert, a heartbeat (#513's marker failing to withhold) or the seek (`lostPauseTally().failed == 0`, pinned in `test/syncplay-e2e-scrub-pause.test.ts`), and still prints the seek-resumed count on its `lost to the scrubber's own seek` line. One kind is counted without failing: an unread resume, which can't be attributed. A press the server dropped (`pauseCrossed`) fails since [#547](https://github.com/mikkerlo/anime-downloader/issues/547), as the `seek` it reads as: the scrub reached the server first and the pauser's press crossed its forced update, so the room never paused and no scrubber frame resumed anything. That shape is the pauser's to recover, and until #547 it never did: #513's marker, armed for the crossing seek's resume (and for the room's periodic resume behind it) that the pauser's pending-pause hold declines, withheld the heartbeat that would have re-asserted the press, and the hold expired before the next one. Where the pauser does re-assert in time, both peers pause together on the scrub's target, which is not S10's drift. #546 counted it apart, as `dropped`; #547 removed that bucket with the cause. It is what `resumedBy` had been reading as the seek: the one such S11 run in #544's full-suite run, and the S11 and S11c ones #535 recorded, were all of it, with the scrubber never having heard the pause. S11c (also asserting that no run sends a re-assert) and S12l are scored the same way | `syncplay-ignoring-on-the-fly.test.ts` (#524 block: the server half of both shapes, a reference model of the ignore gate fed this client's own frames, and the scrubber's side of shape 1 snapping to the room; since #535 the re-assert applied with no pause change, the TTL bound on re-assert attempts and the dropped-frame pins); #535's 2a on two peers in both directions in `syncplay-two-peer-ignore-counters.test.ts`; the snap itself in `syncplay-pause-edge-lockstep.test.ts` and the composable's "a pause edge snaps to the room" block; #537's crossed 2 s scrub on two peers across the model's opt-in ignore window in `syncplay-two-peer-crossed-scrub.test.ts`; #544's uncrossed 2 s scrub, the pause acked before the scrub left and applied while it loads, in `syncplay-two-peer-uncrossed-scrub.test.ts`, its 2b keep on two peers in both directions in `syncplay-two-peer-ignore-counters.test.ts` and the TTL case's user seek in `syncplay-ignoring-on-the-fly.test.ts`, and the `crossedOurChange` flag, the never-asserted seek and main's arm gate in `syncplay-pause-edge-lockstep.test.ts`; #547's dropped press re-asserted inside the hold at every heartbeat phase in `syncplay-two-peer-crossed-scrub.test.ts`, the marker skip and its latch in `syncplay-ignoring-on-the-fly.test.ts`, and the scorer without `dropped` in `test/syncplay-e2e-scrub-pause.test.ts` | `seek.spec.ts` |
| S12: S10's race at −1 / 0 / +1 ms with every load delayed 1–2 s by the fixture server, so the scrubber's seek is still in flight when the pause reaches it (#524). `bad == 0` on drift once the seek has landed, and at least one run must record the pause arriving before the scrubber's `seeked` (`pauseInFlight`) | the composable's "#488 hold covers the snap" cases | `seek.spec.ts` |
| P1 (B seeks at most once on the pause and sends no `doSeek`), P1b: the pause reaching B 0.8 / 1.5 / 2.5 s behind A, set back by half-rate playback, so B snaps exactly once and sends nothing back (#524) | `syncplay-two-peer-playpause.test.ts` (#524 block: 0.4 / 0.6 / 1.5 / 2.9 s behind and 1.5 s ahead) | `pause.spec.ts` |
| P2, P3, M8 | `syncplay-two-peer-interactions.test.ts`, `syncplay-two-peer-heartbeat-crossing.test.ts` (P2's shape) | — |
| P5, M1 | `syncplay-two-peer-adoption.test.ts`, `syncplay-two-peer-playpause.test.ts` | — |
| P6, P7, P8 | — | `pause.spec.ts` |
| P7f, P6f: pause, then a quality / translation switch 0 / 20 / 50 / 200 ms later, the gaps recorded per run; `SYNCPLAY_E2E_N` is the per-bucket N, default 10 (#498; P7f was ✗ before its fix). The intermittent reds after #509 were #513, not the switch: a stale `paused: false` crossing the pause 4–36 ms after the press, in any bucket, so the switch is incidental and the 80 presses per job are what find it | `syncplay-two-peer-quality-switch.test.ts`; #513's two shapes in `syncplay-two-peer-pause-heartbeat-race.test.ts` and the adopted-arm block of `use-syncplay-client.test.ts` | `pause.spec.ts` |
| P12 | the #350 block of `test/renderer/composables/use-syncplay-client.test.ts` | — |
| M3 | `syncplay-frozen-snapshot.test.ts` | — |

E1 / E6 score #486 off `staleOutcome` (`e2e-syncplay/helpers/score.ts`),
whose `maxCtFirst4s > 9` term also catches #497: the follower seeks its new
element to its saved progress 2–7 ms after `loadedmetadata`, shows "Resumed
at …", and the room pulls it back 60–300 ms later, so a 200 ms sample can land
inside the flash (#514, five CI runs). E5 keeps the two apart with disjoint
press bands (`e5Position` / `e5Split`); E1 / E6 cannot, because E1 run 2k and
E6 run 2k+1 share a band. `resumeSplit` reads #497's own output instead. A
seek in E5's set (past 5 s, on the new element, after the press) is #497's
when a `resume-toast` record names its target (`formatTime` floors, so the
pairing is `Math.floor(ct)` against the toast's m:ss) within 50 ms on either
side; the probe's `MutationObserver` fires on Vue's flush, ahead of the queued
`seeking`. Such a seek excuses only the `maxCtFirst4s > 9` term, only when it
lands in that term's `[lmAt, lmAt + 4000]` window with no unpaired seek past
5 s beside it; `lm.ct > 5` and `ct2 > 7` stay #486. Every other seek within
±15 s of the instance's own pre-press `ct` (measured in `transition()`, not
the drawn `t`) is recorded as `old`. #497 is fixed, so every scoreable run
asserts `foreignSeek == 0` and no `Resumed at …` toast on either instance
(`resumeToast`), and keeps its trace when either is set. The split stays so a
#497 regression reads as `foreignSeek`, not as #486.
`test/syncplay-e2e-stale-outcome.test.ts` replays the five failing B traces
and pins the row's wiring to the spec source.

P7f's Tier 1 half needs an element that can start itself, which
`HarnessVideo` cannot by default. `autoplay: true` is the opt-in model of the
`<video>`'s bare `autoplay` attribute (#498): a load arms the can-autoplay
flag, `play()` and `pause()` clear it (`pause()` even on an already-paused
element, which fires nothing, the #348 disarm), and a `readyState` write
reaching HAVE_ENOUGH_DATA with it armed on a paused element starts playback
and queues `play` with no `play()` call. Off by default, because every older
fixture assumes an element that never starts itself. `HarnessVideo.delivered`
logs every event `tick()` hands out, which is what the file's model of
`PlayerView`'s `awaitingFirstAutostart` latch reads: set at construction (the
mount), cleared by the first delivered `play` or `pause`. The pre-start cases
(a switch before the first autostart, solo and in a live room) pin that the
disarm leaves a solo autostart alone and still disarms inside a session.

## The PlayerMedia contract (#823)

`test/helpers/player-media-contract.ts` turns the timing contract in
`PlayerMedia`'s doc comment into cases that take any implementation. It imports
nothing from Vitest or Playwright, because it runs in both:

- `e2e/player-media-contract.spec.ts` bundles it into the app's page and runs it
  on Chromium's own `<video>` over `anime-video://`. This is the reference.
- `test/renderer/lib/player-media.test.ts` runs it on `HarnessVideo`. Its rig
  names the events the model fires, and a case is held only to the order of
  those. What the model leaves out is listed in `NOT_MODELLED` with the reason,
  and a listed case has to fail, so the list can't go stale. The contract is
  why `HarnessVideo.reload()` leaves the element paused with no `pause` event:
  Chromium fires none, and the model did until #823.

A new engine adds a rig (`media`, `load`, `advance`, `dispose`) and runs every
case. When a case fails there and passes on the real `<video>`, the engine is
wrong, not the case.

`e2e/player-episode-switch.spec.ts` pins the flow above the contract, on
downloaded MP4s: a translation switch at 2:00 goes on from 2:00, Next while
playing starts the new episode at 0, and `watchProgress` gets each episode's own
position and translation.

## Shared Library two-instance suite

```bash
npm run test:e2e:shared-library  # two built instances share one drive; run `npm run build` first
```

#587 runs the Shared Library story end to end on two built app instances:
export on PC A, open on PC B offline, watch there, bring the drive back,
merge on A, Shikimori ends up right. The scenario and its assertions are in
[Shared Library › Tests](./shared-library.md#tests). Like Tier 2 above, it is
a separate top-level directory (`e2e-shared-library/`) with its own config
(`playwright.shared-library.config.ts`), so `npm run test:e2e` never collects
it; `test/shared-library-e2e-workflow.test.ts` pins that, the npm script's
`xvfb-run -a`, and the workflow's step order and `paths:` filter.

- **Launches.** Each instance gets its own profile from
  `e2e/helpers/profile.ts` (`makeProfile`, `launchApp`, `assertUserData`,
  `assertNoDownloads`), muted, unthrottled and unfocused under `xvfb-run -a`,
  and is closed by its recorded pid (`helpers/duo.ts`).
- **No network.** Shikimori and smotret are local stubs behind
  `ANIME_DL_SHIKIMORI_ORIGIN` and `ANIME_DL_SMOTRET_API_BASE`, started by
  `helpers/stub-servers.ts` over the shared ones in `e2e/helpers/stubs/`
  ([below](#stub-servers-and-the-two-tracker-spec)); both profiles set
  `prefetchNextEpisode: 'off'`. The Shikimori stub keeps one rate row per MAL
  id, so the spec asserts Shikimori's final rate rather than the sequence of
  requests.
- **The drive** is a temp folder renamed in and out of A's mount parent
  (`ANIME_DL_MOUNT_PARENTS`), and a window-focus event asks the poller for a
  tick.
- **Watching to the end.** The player marks an episode watched at 80% of its
  duration after 180 s of playback, counted from `Date.now()` deltas between
  `timeupdate`s (`PlayerView.vue`). `test-pattern.mp4` is 1 s long, so the spec
  builds 45 s clips with ffmpeg and runs B's renderer `Date.now()` six times
  faster while it plays (`speedUpClock`). Main's clock, which stamps every
  field clock, is untouched.
- **Generations.** Around each merge it triggers, the spec waits for
  `sync:get-status` to be idle, reads `state.json`'s `generation`, triggers,
  waits again, and asserts exactly +1. Runs it doesn't trigger finish before
  the baseline is read.
- **The store** reaches `config.json` on a 500 ms coalescing timer, so reads
  of a profile's store after an action are polled.

CI runs it in `.github/workflows/shared-library-e2e.yml` (Linux only; the
per-OS checks are #587's manual matrix), after `scripts/ci-install-ffmpeg.sh`
and `scripts/ci-electron-libs.sh`: the profile helper links ffmpeg from
`PATH`, and the spec builds its clips with it.

## Stub servers and the two-tracker spec

`e2e/helpers/stubs/` holds the local stand-ins both Playwright suites use
(#717), one `http.Server` each, on its own port:

- **`server.ts`** is the listener. `stop()` calls `closeAllConnections()`
  before it awaits `close()`, so a keep-alive socket the app holds can't keep
  a "stopped" stub answering, and the close never waits for the client's idle
  timeout. `restart()` listens again on the same port, retrying while the old
  listener's port is still held, so the app's configured origin stays valid.
- **`shikimori.ts`** keeps one rate row per MAL id: `whoami`, the profile,
  the rates list and `user_rates` GET / POST / PATCH, with a request log
  (`calls`). Every other path is a 404.
- **`smotret.ts`** answers 404 everywhere. It is the offline probe's smotret
  host: any HTTP answer is "up", so with a tracker's stub stopped the app
  stays online. Besides `base` it offers `domainBase`,
  `…/smotret/{domain}/api` (#801): the app replaces `{domain}` with the
  chosen address's id on every read of `ANIME_DL_SMOTRET_API_BASE`, so a
  request meant for `.org` lands on `/smotret/org/…`, posters included.
  `e2e/smotret-domain.spec.ts` uses it to watch a switch. Under `base`, which
  has no `{domain}`, every address uses the same stub path, and a stored
  smotret poster URL on any known host redirects to the stub.
- **`anilist.ts`** is one GraphQL `POST` endpoint, answering by operation name
  (`Viewer`, `MediaListCollection`, `MediaList`, `SaveMediaListEntry`,
  `DeleteMediaListEntry`, and `IdMap` / `Airing` / `Details` for
  `Page { media(idMal_in) }`) in the shapes of `test/fixtures/anilist/`. It
  keeps one entry per media id, stores a score at the user's `scoreFormat`
  step, logs each request with its variables (`calls`, `mutations()`), sends
  `X-RateLimit-Limit` / `X-RateLimit-Remaining`, and refuses another token.

`e2e-shared-library/helpers/stub-servers.ts`' `startStubs` is a thin wrapper
over the Shikimori and smotret stubs with its 6.x shape: `calls` is the
Shikimori log alone, plus `rate(malId)` and `close()`.

`e2e/two-trackers.spec.ts` runs in the blocking `npm run test:e2e` (one
instance; about 1.6 minutes). Shikimori is the primary, with a list and two
downloaded episodes of a 12-episode title at `watching` 2; AniList is
connected from its Settings card with the stub token, on `POINT_5`. Each step
asserts the stub logs, both queue lengths and the sidebar popover:

1. The `Viewer` check passes and Shikimori stays primary.
2. The review shows the seeded differences only (a POINT_5 step is not one),
   and its winners land in each stub through the queues. Once both queues are
   0, both logs are snapshotted; every count below is from that snapshot.
3. Marking episode 3 (played past the watched rule, the clock sped up 6×)
   PATCHes Shikimori and sends AniList exactly one `SaveMediaListEntry` with
   `progress` and no `scoreRaw` or `status`.
4. With the Shikimori stub stopped, marking episode 4 grows Shikimori's queue
   to 1 and its log not at all, AniList gets its write, the popover shows
   Shikimori "1 pending" and AniList "Synced", and the Offline pill never
   appears (a `MutationObserver` records it, not a sample).
5. After `restart()` and a trigger, Shikimori's queue drains with its PATCH,
   and AniList's log doesn't grow.

Pointing smotret at the Shikimori stub's port instead turns step 4 red: the
probe loses both hosts, the app goes offline and AniList's write never arrives.

## Scenario matrix (offline)

`test/integration/offline-matrix/` (#659) checks Prepare for offline's
Downloaded episodes and Shared Libraries steps, and the readers they have to
agree with, over store states built on purpose rather than the ones a step
test's author had in mind. #655 and #657 were both states no test built.

- **A world is one PC.** `buildWorld(spec)` in `test/helpers/offline-world.ts`
  writes temp hot and cold roots with the episode files the spec declares, and
  a `makeHarness` / `InMemoryStorage` store with `downloadedEpisodes`,
  `downloadedAnime`, `library`, `animeCache`, `recentAnimeMeta`,
  `autoDownloadSubscriptions` (a title's `subscribed`, as a full entry) and
  `watchProgress`. Over it run the real cold-storage, anime-cache and
  attached-library services and the cache scope. A spec with a `library`
  copies the checked-in fixture library into the world's root, and `ready()`
  attaches it, then applies the spec's damage (an item deleted or cut short,
  the drive unplugged). It is not an `App` reconstruction: it registers only
  the routers a row's oracles and actions call (`player` and `anime` for O1 and
  O9, `downloaded-anime` for Library → Delete, `downloads` for
  cancel-by-episode, `shared-library` with the real import service for Copy to
  this PC), and builds the export service only for O3.
- **One world at a time.** The `ipcMain` mock has one handler map and `handle`
  overwrites quietly, so a second live world's routers would answer the first
  one's `invoke` with no error. `buildWorld` throws while a world is live, and
  `dispose()` (the runner's `afterEach`) calls `__reset()`.
- **Steps 3 and 4 use the production deps.** `index.ts` hands
  `localIntegrityDeps(...)` and `metadataDeps(...)` from
  `src/main/services/prepare-offline/wiring.ts` straight to the step factories,
  and the world calls the same builders over its own services, before its
  download-manager stub exists, as `index.ts` does. So the roots rule, the
  ffprobe guard, the record chain, the cache scope and the late-bound download
  manager are the shipped ones; the world overrides only `concurrency` (1, so
  detail lines come in entry order). The ffprobe path is a real temp file and
  the probe a stub; the stub's `getActiveDownloadByPath` is the real method run
  over the stub's queue.
- **Steps 1, 2, 5 and 6 are not.** Their deps stay inline in `index.ts`, and
  the world builds them by hand, as `prepare-offline.test.ts` does. Step 1
  checks the world's own binaries folder (ffmpeg and ffprobe there unless the
  spec says ffmpeg is missing, fpcalc always), and its `ensureFfmpeg` answers
  as the real one does without a download. Step 2 reads the store's
  `shikimoriUser`, as `index.ts` does, over a stand-in for the sync service
  whose drain sends the whole `shikimoriUpdateQueue`. Step 5 gets the
  attached-library service itself, as in `index.ts`; step 6 lists the same
  libraries, and its `runAll` is a stub that throws, since no row runs a sync.
  `runPrepare()` runs all six through the real runner, in `index.ts`'s order,
  and every step asks the real offline service, over the store's
  `workOffline`, whether it is offline. That order is a copy too. So S27–S30
  check the runner over these deps, not the production wiring: only the e2e
  case that drives a run through the built app checks the real wiring of
  those four and the real order.
- **Oracles** (`test/helpers/offline-oracles.ts`) each return a list of
  violations, `{ scenario, entry, oracle, actual }`. O1: ok means the offline
  player route (`GET_ANIME`, then `player:find-local-file` under
  `getAnimeName`) finds that entry's file; for an attached library's item that
  step 5 counts ok, the drive's file or this PC's copy of it. O2: no recorded
  entry with its file on disk, no record-less entry whose file is on disk
  under one of the title's names (from any record the store holds for it,
  or its auto-download subscription name, the folder it lands in; #676),
  and no item with its file on the drive, is skipped silently, except a
  deleted title's leftovers. O3: a deleted title's entries get no line, no
  count and no export row, before and after a restart's reconcile. O4: an
  entry on an unplugged cold drive names the drive, and an unplugged library
  gets step 5's "not connected" line with no item reported missing. O6: steps
  4 and 5 change no store key and no file; in a row with `expectRun`, the
  whole offline run doesn't either, apart from the runner's own
  `prepareOfflineLastRun`. O7: an action on one episode, or a Library → Delete
  that leaves some of a title's files on disk, never drops the title's record
  or cached details while its files remain. O8: an entry's problem is a line,
  never a failed step, and the summary adds up. O9: every title on a line or
  counted ok opens offline. O10: no entry step 4 reports as "the video file
  is missing" has its file on disk under one of the title's names (a folder
  no record or subscription names counts as missing, mikkerlo's scope on
  #680); the away-root lines (#664) aren't "missing" lines. O11: a restart's
  reconcile keeps every entry whose file is on disk under one of the title's
  names, apart from a deleted title's (#679). To tie a count to its entry or
  item, steps 4 and 5 are also run over each entry and item alone. O5 (the
  readers of `downloadedEpisodes` agree on every key shape) and the legacy-key
  rows S19 and S20 join once mikkerlo's export issue for two-part keys is
  filed.
- **The pairwise sweep** (`pairwise.ts`): 23 worlds, P01–P23, of one title
  with one entry, which together hold every pair of values of 15 factors
  (record, starred, cache, `recentAnimeMeta`, watched recently, key shape,
  location, folder, file state, tag, container, mode, ffmpeg, `playerMode`,
  offline). Cold storage needs advanced mode, and a row with no file on this
  PC (nowhere, or on an unplugged cold drive) has no folder, file state, tag
  or container, so those pairs count only in a row whose file is there. An
  online row runs step 3 first. Each row runs O1, O2, O6, O8, O9, O10 and O11; a
  row whose O9 fires cites S11's acceptance (no record, outside the Library and
  the cache scope) or S12's (a title in the cache scope whose details aren't
  cached, in an offline run). The rows are a committed literal table.
  `pairwise-coverage.test.ts` builds no world: it recomputes the pairs from the
  factor list and checks that the rows cover every one, that each row covers a
  pair no other does, and that each row's world spec reads back as its values,
  so a new level, or a deleted row, fails and names the uncovered pairs. S32
  runs O6 over every pairwise world again with the fixture library attached, so
  step 5 runs too.
- **Adding a factor level**: add it to `FACTORS`, teach `rowScenario` and the
  self-test's read-back what it means, then add or change rows until the
  self-test names no uncovered pair.
- **Adding a row**: append to `scenarios.ts` with a made-up id range, the
  oracles it runs, and step 4's exact output as `expect` (step 5's as
  `expectAttached`, a whole `runPrepare()` as `expectRun`). Cite issue numbers
  and function names, never `file:line`, in the table and its comments, so a
  change that moves `local-integrity.ts` doesn't have to edit the matrix. A new
  axis value goes into `WorldSpec` and the builder first.
- **`known` pins.** A pair that reports violations because of a filed bug
  carries `known: { issue, oracle, violations }`, the exact list seen today
  with temp roots normalised to `<hot>`, `<cold>` and `<root>`. The fix PR
  turns it red and removes it (the flip). A pin and its fix can land in either
  order: a bug fixed before its row lands is a row with no pin.
- **`agreed` exemptions.** A pair whose violations are behaviour mikkerlo or an
  approved plan accepted carries `agreed: { source, oracle }`. The oracle still
  runs and must report at least one violation, so a stale exemption goes red
  once the behaviour changes. A guard test accepts only a positive issue number
  for `known` and a GitHub comment URL or a quoted Risks line
  (`#657 Risks: "…"`) for `agreed`.
- **Locked-file rows** use a read-only folder for a file Windows holds open, so
  they are skipped on Windows and as root.

### The e2e cases

`e2e/offline-prepare.spec.ts` runs Prepare for offline on the built app, with
Work offline on, over profiles seeded as the store a matrix row leaves (no
download or Delete runs there).

- **Case 1** seeds S01, S10 and S14 and runs Prepare from Settings → General.
  It asserts the six steps in `index.ts`'s order, the offline and "not
  available" statuses of steps 2, 3, 5 and 6, and the Downloaded episodes row:
  `Ready`, with `2 of 2 episodes ok` (S14 skipped). It is the only check that
  the real step order and the production wiring of all six steps match the
  matrix's copy. The ffprobe it runs is real (`makeProfile` links it from
  `PATH`), so each file it expects ok is a copy of `e2e/fixtures/test-pattern.mp4`.
- **Case 2 (O9)** seeds S07 (#660) and S17 (#664), checks their lines, and
  follows a line's link to its title's page offline, once per title, each on
  its own launch with a single run, written that way for #675 (the spec says
  why); it can go back to two runs in one launch now that #675 is fixed.
  The page paints from `GET_ANIME_CACHE` and falls back to offline
  `GET_ANIME`, so the case stays green while either route still answers from
  the title's cache entry.

## MyAnimeList fixtures

#702 (T6) adds `test/fixtures/mal/`: the list pages, the entry reads and
writes, `/users/@me`, the capability reads, the token responses and the error
bodies (400 "Invalid client id", 403 `forbidden`, 403 "DoS detected",
`invalid_grant`, `invalid_client`, `invalid_token`, 404).

- **Written, not captured.** They follow MAL's documented and
  community-reported shapes: no real MAL account was used. The slice's verify
  list ([Trackers › MyAnimeList](./trackers.md#myanimelist)) replaces them
  with captures.
- **The fake.** `test/helpers/fake-mal.ts` serves them as a fake `fetch`
  behind the two unpackaged-only overrides, `ANIME_DL_MAL_API_BASE` and
  `ANIME_DL_MAL_OAUTH_BASE`, so every request still goes through
  `fetchWithTimeout` and the MAL client. `ANIME_DL_MAL_LOOPBACK_PORT=0` gives
  the sign-in loopback a free port.
- **The construction.** `test/helpers/mal-tracker.ts` builds MAL the way
  `index.ts` does (`createMalTracker`), with the real lifecycle, vault,
  fan-out and router, for the drain and primary-branch tests.
