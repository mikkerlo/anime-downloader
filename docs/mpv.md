# libmpv

The app's own player will be able to play through libmpv (epic #821). This page covers what exists so far (#824): the native module, the process it runs in, and how it is built and packaged. **The player doesn't use it yet.** Windows x64 only.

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

**What it costs everybody on Windows** (measured with 7.11.11): the installer grows from 127.7 to 168.2 MB. The portable version unpacks itself on every start and took 2.50 s to its first page instead of 2.20 s, on a fast PC.

**The library** is mpv's official `-lgpl` build of v0.42.0 (`scripts/fetch-libmpv.mjs`), **for development only**. It contains GPL code (libzvbi) and must not be handed out: `check.yml` takes it out of the builds that a pull request offers for download. #841 makes the app's own build, and #834 switches to it and adds the notices. **No version with libmpv may ship before that.**

## Tests

On Windows, after the two commands above:

```bash
cd native/mpv
set LIBMPV_PATH=%CD%\dist\win32-x64\libmpv-2.dll
cargo test --release
node --test tests/addon.test.mjs
```

`MPV_TEST_ADAPTER=software` runs them on Windows' software graphics device. The Windows leg of `check.yml` does that, because its runner has no graphics card.

`scripts/check-packaged-mpv.mjs` runs on every packaged app: libmpv is in the Windows package only, both files need nothing but Windows itself, and the packaged app loads the library and draws with it.
