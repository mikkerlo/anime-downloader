# Anime DL App — Design Document

Electron + Vue 3 + TypeScript desktop app for downloading anime from smotret-anime (Anime 365) at the address the user picks: smotret-anime.app, .co or .org (formerly smotret-anime.ru).

This document is an index. Each subsystem lives in its own page under [`docs/`](./docs/) so it can be read and updated independently.

## Subsystems

| Topic | File |
|---|---|
| Top-level architecture, process model, full main + renderer file map | [docs/architecture.md](./docs/architecture.md) |
| Cross-component data flow: Home, Search, Navigation, Episodes, Downloads, Merge, File Management, Cleanup, Library | [docs/data-flow.md](./docs/data-flow.md) |
| IPC channel reference + broadcast subscription contract + ownership rule | [docs/ipc.md](./docs/ipc.md) |
| Shared TypeScript types | [docs/types.md](./docs/types.md) |
| `electron-store` settings schema | [docs/settings.md](./docs/settings.md) |
| Watch progress + auto-resume + tracker sync on watched (Shikimori's; with 2+ trackers, the primary and its mirrors: [docs/trackers.md](./docs/trackers.md)) | [docs/watch-progress.md](./docs/watch-progress.md) |
| Hot/cold storage and on-disk file layout | [docs/storage.md](./docs/storage.md) |
| Shared Library (epic #563): overview and roles, on-drive format, export, open and claim, copy to this PC, drive detection, the Shared Libraries tab, lifecycle, the 3-way merge, review and history, Prepare for offline, privacy, per-OS limits | [docs/shared-library.md](./docs/shared-library.md) |
| Built-in video player (MSE, Anime4K, SubtitlesOctopus, prefetch, episode nav) | [docs/player.md](./docs/player.md) |
| libmpv (epic #821): the native module, its own process, the rules for shared textures, building and packaging | [docs/mpv.md](./docs/mpv.md) |
| Auto-update via `electron-updater` | [docs/auto-update.md](./docs/auto-update.md) |
| Shikimori's own: the OOB OAuth flow, `shikimori.ts` and session expiry, its rate cache codec, the profile dashboard and detail prefetch, its Friends source, its For You build, its calendar and chronology branches, its drain classes (multi-tracker sync and the connect-time reconcile review: [docs/trackers.md](./docs/trackers.md)) | [docs/shikimori.md](./docs/shikimori.md) |
| Trackers (epic #688): the `TrackerProvider` seam and session pinning, the error taxonomy and its per-class policy, the classifiers, the canonical status vocabulary, the sync service, the offline queue, the drain and parking, offline snapshots, the fan-out writer, the reconcile review, the `tracker:*` IPC surface, accounts and sign-in, primary, mirrors and feature sources, For You, the calendar view, auto-download, Friends, AniList and MyAnimeList | [docs/trackers.md](./docs/trackers.md) |
| Watch Together (Syncplay) | [docs/syncplay.md](./docs/syncplay.md) |
| FFmpeg merge codecs and progress | [docs/ffmpeg.md](./docs/ffmpeg.md) |
| Local OP/ED skip detection (Chromaprint) | [docs/skip-detection.md](./docs/skip-detection.md) |
| smotret-anime API endpoints, the chosen address, Test connection and the stored-URL redirect | [docs/smotret-api.md](./docs/smotret-api.md) |
| Build + packaging | [docs/build.md](./docs/build.md) |
| Testing: runners, layers, structural source-scanning tests, IPC contract guard, coverage thresholds | [docs/testing.md](./docs/testing.md) |
| Renderer architecture — component layout, Pinia stores, composables, path aliases | [docs/renderer.md](./docs/renderer.md) |

For project conventions (jj workflow, commit/release flow, IPC pattern, plan template), see [CLAUDE.md](./CLAUDE.md).
