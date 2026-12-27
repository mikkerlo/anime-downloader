# libmpv

The app's own player will be able to play through libmpv (epic #821). This page covers the native module, the process it runs in, how it is built and packaged (#824), and how the player uses it (#825).

**It is the third choice of Settings > Player > Default player** (#827), "mpv (beta)", on Windows x64 only. It plays finished downloads and Shared Library episodes, `.mp4` and `.mkv`. Streams and growing `.part` files stay with Built-in.

## Choosing the player (#827)

`playerMode` is `'system'`, `'builtin'` or `'mpv'`. `src/renderer/src/lib/player-engine.ts` has the rules, and the `player-engine` store has the mode and what is known about mpv, both read at app start.

- **Inside the app or not** is `isInAppPlayer(mode)`. Nothing else may compare the mode with `'builtin'`: that sends an mpv user to the system player. A test scans for it.
- **Which engine** is `resolveEngine`, asked at every change of source. mpv takes a finished file while the mode is `'mpv'`, nothing known speaks against mpv, and it hasn't failed in this player. So a half-downloaded series changes engine between episodes, in the same player and without a question.
- **A stored `'mpv'` that can't run** (another platform, a build without mpv, a missing file, a failed "Load and test", or an earlier open in this app start in which mpv itself didn't start: `noStart`) plays in Built-in. The player says why once per app start. Settings shows Built-in as the choice in effect, and a failed mpv as a disabled button with its reason.
- **An `.mkv` needs no ffmpeg** when mpv will play it, so the shared-libraries store's `canPlayMkv` and `usePlayFromDrive` don't ask for it. With System and Built-in they still refuse.

## The process

libmpv runs in a utility process of its own (`src/main/mpv-host/host.ts`, started from `src/main/index.ts` through `createMpvService`). A crash in mpv, a decoder or the graphics driver ends that process and not the app.

- **Main never loads the module or the library.** `src/main/lib/mpv-library.ts` only looks whether the files are there. `test/mpv-host-isolation.test.ts` checks that `host.ts` is the only file that can load native code.
- **Nothing is loaded until it is needed.** Settings > Debug > mpv shows "Included, not loaded" until "Load and test" is pressed. The button calls `mpv:get-status` with `load: true`. That starts the process, reads the versions, draws a few generated frames, reads them back through a second graphics device, and ends the process.
- **An uncaught error ends the process.** Electron keeps a utility process after one, and it then answers nothing any more. `host.ts` exits instead, and main reports the exit.

## Frames

mpv draws into Direct3D 11 textures. The module duplicates a handle to each texture into **the page's process**, and the page imports it with Electron's `sharedTexture.subtle.importSharedTexture`. Frames don't pass through main, so a busy main process doesn't disturb the picture (#822 has the measurements).

This needs `sandbox: false` on the window, as the app has today: the preload builds the handle's `Buffer` and holds the port, and the mpv process opens the page's process.

`sharedTexture` is marked experimental in Electron.

### Rules for the handles

`native/mpv/src/share.rs` keeps them, and `native/mpv/tests/page.rs` tests them against a real second process, whose handle count has to be back where it started.

- **Only the mpv process closes a handle it made**, and each one once. Electron's import makes a copy of its own.
- **Textures come in numbered rings.** A change of size or device starts a new ring. The old ring's handles stay open until the page calls `ringPassed` with a newer number, because a frame that names one may still be waiting in the port, and Windows reuses handle values quickly.
- **At most two old rings wait.** After that, the size stays as it is until the page catches up. Dragging a window edge can't fill the memory.
- **`detachPage`** (the port closed: a reload, a crash, a close) closes every handle still open in the page's process, imported or not. A reload can keep the same process.
- **A texture is never taken back from a page that is still there.** With all six in use, or while the page is hidden, frames are skipped. mpv's timing and the sound go on, and the newest picture follows as soon as a texture is free.
- **A new page starts as visible.** A page that reloads reports itself as hidden on its way out.
- **If the mpv process crashes**, its handles stay until the page's process ends: at most one ring for each crash.

A frame is handed over only after a Direct3D fence says that the graphics card has finished it. Chromium reads the texture without a lock.

### The graphics adapter

mpv has to draw on the adapter Chromium uses, or the page can't import the textures. Electron doesn't report the adapter's LUID, so `src/main/mpv-host/adapter.ts` takes the ids of the active device from `app.getGPUInfo('complete')`, and the module uses the first adapter with those ids. A PC with two identical cards, or a virtual display that lists the card twice, relies on the first one being the right one.

`rebuild` moves to another device while a file is open. It switches the video track off first: when a render context is freed under a playing track, mpv ends a file that has no sound. If the new device can't be made, the track stays off and the sound goes on. The next `rebuild` that works switches it on again. A file without sound waits, paused, for that.

Each render context leaves about four handles behind in the mpv process. They come from libmpv: creating and freeing only the device leaves none. Memory doesn't grow with the number of opens.

## The module

`native/mpv/`, Rust with N-API. `index.d.ts` describes it for TypeScript and is kept in step by hand.

- libmpv is loaded at run time by full path (`LoadLibraryExW`, searching only its own folder and System32). A missing or broken file becomes a reason the app can show, and the user can put another build in its place, as the LGPL requires. For that reason the app doesn't compare the library's size or hash.
- It is linked with `+crt-static` and needs no Visual C++ runtime.
- Every C callback catches its panics.
- Property values cross into JavaScript as JSON text.

## Building

```bash
npm run fetch:mpv    # the pinned libmpv, checked by SHA-256
npm run build:mpv    # the module; does nothing except on Windows x64
```

Both put their files in `native/mpv/dist/win32-x64`. In a checkout the app reads them from there, and `build.win.extraResources` puts them in `resources/mpv` of the Windows package. Without them the app works: it says that this build doesn't include mpv, or names the one that is missing. Linux and macOS need no Rust.

Building needs `rustup` and Microsoft's C++ build tools. `rust-toolchain.toml` names the Rust version, and `rustup` installs it on the first call.

**What it costs everybody on Windows** (measured with 7.11.11, packed like a release): the installer grows from 118.9 to 126.7 MB. The portable version unpacks itself on every start and took 5.6 s to its first page instead of 5.2 s. Both are the median of 6 starts, taken in turn after one of each that didn't count, on a Ryzen 9 9950X3D with an SSD: from starting the `.exe`, with a new profile and no network, until the remote debugging port lists a page. Don't compare them with numbers from a package that was compressed differently: that alone moved the start from 2.2 to 5.2 s.

**The library** is the app's own build, from [anime-dl-libmpv](https://github.com/mikkerlo/anime-dl-libmpv) (#841): LGPL version 3 as a whole, and only what the player needs. `scripts/fetch-libmpv.mjs` pins the release by SHA-256. mpv's official `-lgpl` build can't ship, because it contains GPL code (libzvbi). The library has its own repository because `electron-updater` reads this one's latest release.

**The notices** (#834) are `native/mpv/THIRD-PARTY-NOTICES.txt`, shipped as `resources/mpv/THIRD-PARTY-NOTICES.txt` and opened by Settings > General > Current version > Licences. `npm run notices:mpv` writes the file from the library's release, `cargo metadata`, the Rust toolchain (its standard library is in the module too), the font and the shaders. The Windows leg of `check.yml` runs it with `--check` and fails when the file is out of date.

### Updating mpv or FFmpeg

The library opens files from the internet, so security fixes matter. mpv and FFmpeg aren't the only ones: FreeType and HarfBuzz read the fonts inside an MKV, libass reads the subtitles, and dav1d decodes AV1. **The owner of this repository** follows every source in the library's [`manifest.json`](https://github.com/mikkerlo/anime-dl-libmpv/blob/main/manifest.json), first of all [mpv's releases](https://github.com/mpv-player/mpv/releases) and [FFmpeg's security page](https://ffmpeg.org/security.html).

1. In `anime-dl-libmpv`: change the commits in `manifest.json`, raise `version`, and tag it. Its workflow builds, checks every licence, plays every format on Windows and publishes.
2. Here: put the release and its SHA-256 (from `SHA256SUMS`) into `scripts/fetch-libmpv.mjs`, and run `npm run fetch:mpv` and `npm run notices:mpv`.
3. `npm run test:mpv-player` on Windows, and CI.

A release there is never deleted or changed: the licence wants the source available for as long as an app with the library is.

## Playing a file (#825)

```
PlayerView ── media() ── MpvMedia ── port ── session ── native module ── mpv
     │                                          ▲
     └─ mpv:open, mpv:close ── main ────────────┘
```

- **`MpvMedia`** (`src/renderer/src/lib/mpv-media.ts`) is a `PlayerMedia`, so the resume logic, progress, skip buttons, auto-advance and the Watch Together client need no code for mpv. It is ahead of mpv: `play()`, `pause()` and a seek count at once and go out as intents. mpv decides only the clock, the end of the file, stalls and errors.
- **The session** (`src/main/mpv-host/session.ts`) runs in the mpv process and moves mpv to whatever the page wanted last. mpv merges property changes and may reorder asynchronous calls. So one request is in flight at a time, and after each reply the newest wish decides the next one. A seek ends at the first `playback-restart` after mpv has replied to it and started it.
- **Main** (`src/main/services/mpv-player/`) starts the process, one for each player, and hands it the page's port. It accepts only an absolute path of an existing `.mp4` or `.mkv`. `close()` resolves once mpv has let go of the file, and `player:closed` waits for that before it releases the player lock. A reload, a crash or the end of the page closes the session too.
- **The numbers.** An open goes through main and everything else over the port, so either can arrive first. The page numbers its opens, every intent and report carries the number (`src/shared/mpv-protocol.ts`), and both sides ignore one that belongs to another open. Without it, a late clock of episode 3 is saved under episode 4 (#371).
- **mpv keeps `pause` from one file to the next**, so the session sets it before every `loadfile`. The page starts playback at the first frame if autoplay is still armed.
- **Volume** is cubic in mpv and linear in a `<video>`: `MpvMedia` sends `100 * cbrt(v)`.
- **A lost graphics device**, or a restart of Chromium's graphics process: main asks Chromium for its adapter again and has mpv move there. After five failures in a row the page gets `mpv:lost`, as it does when the process ends.

**mpv's options** are one list, `options.ts`, set before `mpv_initialize`: no configuration, no scripts, no keys, no files besides the one opened, no saved positions. `access-references=no` and the `file` protocol list both have to stay. Without either, an `.mp4` that is really a playlist makes mpv connect to whatever it names.

### Subtitles (#826)

- **A track in the file** shows from the first frame, with no extraction and no waiting: `sid=1`, the first one, as in Built-in. **It is set after each file has loaded**, before playback starts. Set before `loadfile` it can be lost: when a file with an added track is unloaded, mpv turns `sid` to none.
- **Text from outside** (`subtitleContent`: an `.ass` next to an `.mp4`, or smotret's) wins over that. It goes along with `mpv:open`, and the session adds it as `memory://<text>` before playback may start. mpv has read it as ASS or SRT by itself, so there is no temporary file and no path.
- **Replacing it** while the file plays removes the added track first. `''` goes back to the file's own.
- **Fonts**: those attached to an MKV, then the system's. For a font nobody has, `resources/mpv/fonts` holds Liberation Sans 2.1.5, which covers Cyrillic (Built-in's `default.woff2` is the same family). mpv reads every file in that folder as a font, so its licence is outside.
- **`sub-ass-override=no`**: the author's styles stay as they are.
- Picture subtitles (PGS, VobSub) and text tracks inside an `.mp4` show as well. Built-in has neither.

### Anime4K (#829, #853)

`anime4kPreset` drives both engines. mpv runs the original shaders, **Anime4K v4.0.1** (MIT, `native/mpv/shaders`, shipped in `resources/mpv/shaders`). `shaders.ts` has the lists, by mode, level and how far they enlarge:

| Level | What it is | Work for 1080p at 4K, as frames a second on a two-core Radeon |
|---|---|---|
| `hq` | Anime4K's list for strong cards, and what Built-in's `anime4k-webgpu` modes were ported from | 5.5 |
| `fast` | Its list for weak cards | 18 |
| `light` | Ours: the smallest `Restore` and one small ×2. For mode C, `Denoise` ×2 | 30 |

- **The page sends only names**: the mode, `anime4kQuality` and `anime4kUpscaleTo`. All three are checked before any is used. The session clears mpv's list and appends one file at a time, so a `;` in the install path can't split it.
- **The menu needs no WebGPU** while mpv plays. A change applies without reopening the file.
- **`anime4kUpscaleTo: '2x'`** leaves out the second ×2 step, and `AutoDownscalePre_x4` with it, which only prepares the picture for that step. The cost follows the number of steps and not the final size, so 1440p and 4K cost the same.
- **Too slow** means that mpv dropped more than 5% of the frames in ten seconds of undisturbed playback (`frame-drop-count`, `shader-watch.ts`). The file's own frame rate isn't used: a file with a variable one can draw every frame and still be below it. The first three seconds don't count, because the shaders compile then, and a pause, a seek, a stall, a new size or a hidden window starts the count again.
- **`auto` then goes one level down** (`shader-ladder.ts`): HQ, Fast, Light, off. Below a quarter of the frames it goes past Fast, and past Light where that is no less work. **`hq` and `fast` switch off instead.** Either way it is for this player, the page says so, and the saved setting stays. Picking a preset again after "off" is another try.
- **What `auto` has learned** is kept in `anime4kLearned` (`services/mpv-player/shader-levels.ts`), by graphics adapter, mode, size and frame rate of the file, class of enlargement (`stepClass`) and `anime4kUpscaleTo`. A level counts once two players have failed at it, so one busy evening changes nothing. After 30 days it starts one level higher again. Main sends what it knows with `start` and `rebuild`, and the session looks it up at `file-loaded`, before the first frame. The size comes from `track-list`: `video-params` is empty until a frame has been decoded.
- **A shader that doesn't compile** is an error in mpv's log, and mpv draws on without it. The player then switches all of them off, and nothing is learned.
- **Compiled shaders** are kept in `userData/mpv-shader-cache`. The first compile of a level can hold the clock, so the stall watch waits ten seconds after a change.
- **When Built-in takes over** from an mpv that ran less than HQ, Anime4K is off there for this player. HQ is all Built-in has, and it can't tell that it is too slow.
- `blend-subtitles` is never set: it would sharpen the text with the picture.

### When mpv fails (#836)

Whatever goes wrong becomes an `error` of `MpvMedia`, and the player's own overlay shows it with the reason, after saving the position.

- **"Play in built-in player"** reopens the file there. Built-in then plays everything for the rest of this player, so Next doesn't go back to an mpv that fails. The setting stays. For an `.mkv` without ffmpeg the button is disabled and says so.
- **A playback that stops without a word** is found by the mpv process, once a second (`stall-watch.ts`): the clock hasn't moved for five seconds, or for five seconds no frame has reached the page while frames were lost. The page only says which frames it couldn't use. Pauses, seeks, waiting for data, a hidden window and a PC that slept don't count, and neither does one picture held for long.
- **An mpv process that hangs** can't watch itself. It says once a second that it is alive, and after ten missed ones main ends it and the page gets `mpv:lost`. A graphics driver that never answers a `rebuild` ends that way too. A `rebuild` that works but leaves the file without its picture is an error as well.
- **A file that ends early.** mpv, like ffmpeg, can take a read error for the end of the file. Up to 10 s before the claimed length is an end. More than 10% of the length missing is an error, and in between `player:check-file` decides. So a drive that was unplugged doesn't mark the episode watched or start the next one.
- **While a session is open**, and no longer, main keeps the display on during playback and takes the media keys (`desktop.ts`). Chromium does both for a `<video>` by itself. The keys are global shortcuts, so no other app gets them meanwhile.

### In a room (#830)

`useSyncplayClient` gets `MpvMedia` in place of the `<video>` and has no code for mpv. Members can use different players. Joining a room changes nothing in the player.

- **After mpv has failed**, Retry and "Play in built-in player" open the file again in the same mount. `announceNewPlayer()` tells main so: it lets go of the adoption, as for a close and a reopen, and the media that starts at 0 again can't pull the room back. The file stays announced meanwhile. `syncplayPlayerClosed` would clear it for everyone.
- **`waiting`** comes only from mpv's own `paused-for-cache`. Late reports are no stall, so a busy PC doesn't pause the room.
- **The position** is mpv's `time-pos` as last reported, at most a frame old, and it goes on in a hidden window. During a seek it is the target.
- **A seek that begins just as another one ends** drops the older `seeked`. The client would take it for the new seek's and announce that one twice.

`test/services/syncplay-two-peer-mpv.test.ts` runs two real clients in one room, with Built-in, a quick mpv and a slow one in every combination, and random actions (`SYNCPLAY_SEED` picks another sequence).

### Which engine plays

`openInEngine` in `PlayerView` decides at every change of `activeFilePath`, in the same task, so `media()` is already the right one for the code that seeks or plays next.

- **To mpv**: the `<video>` loses its `src` and gets a `load()`, or its sound would go on. MSE, SubtitlesOctopus and the WebGPU pipeline stay off: `prepareMkvForPlayback` returns at once and `initSubtitles` does nothing.
- **To Built-in**: the mpv session closes, and late reports of it are dropped.
- **Both directions** bump the playback source generation, because an operation waiting for the old source must not take an event of the new one.

`MpvSurface.vue` draws the frames on a canvas of the same size in physical pixels. During a resize the last picture stays, stretched, and mpv gets at most ten new sizes a second.

**Not there yet**: growing files and streams (#828, #837).

## Tests

On Windows, after the two commands above:

```bash
cd native/mpv
set LIBMPV_PATH=%CD%\dist\win32-x64\libmpv-2.dll
cargo test --release
node --test tests/addon.test.mjs
cd ..\..
npm run test:mpv-player
```

**`tests/player.ts` runs `PlayerMedia`'s timing contract on the real mpv**, through the same session and `MpvMedia` as the app. It also reads every option back from mpv, and opens playlists named `.mp4` and `.mkv` that point at a local server, which must never see a connection.

**`npm run test:e2e:mpv` drives the built app on Windows** (#835, `e2e-mpv/`). Every frame of its two episodes carries its number, in the picture and in the subtitles, so a test reads off the screen what was really shown. It plays, pauses, seeks, goes to the next episode and back, compares Anime4K's picture, kills mpv and Chromium's graphics process, and counts handles over 25 opens, over reloads, and in one mpv process over 25 files. `mpv-e2e.yml` runs it on the software device every night, and in a pull request when the mpv code or the Electron version changes. It says nothing about smoothness.

Without Windows, `test/helpers/fake-mpv.ts` stands in for mpv, with the habits listed at its top. `mpv-media.test.ts` runs the contract against it at four speeds, `session.test.ts` sends every reply by hand, and `player-mpv-engine.test.ts` mounts the real `PlayerView` over it.

`MPV_TEST_ADAPTER=software` runs them on Windows' software graphics device. The Windows leg of `check.yml` does that, because its runner has no graphics card.

`scripts/check-packaged-mpv.mjs` runs on every packaged app: libmpv is in the Windows package only, both files need nothing but Windows itself, and the packaged app loads the library and draws with it.
