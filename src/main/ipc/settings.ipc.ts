import { ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { ROOT_KEYS } from '@shared/storage-roots'
import type { AppDeps } from './index'

/**
 * Tracker keys (#690, epic #688) that only their own channels may write. The
 * credential keys and `myanimelistClientSecret` hold the credential vault's
 * blob, so a renderer `autoSave` would store a secret in plain text over it;
 * `myanimelistClientConfig` is written with its secret by one call; and the
 * three choices have side effects their setters run. `OWNING_CHANNEL` names
 * their channels by the `CHANNELS` constants (#695, #696), so a rename can't
 * leave the refusal message stale.
 */
const TRACKER_SET_DENIED = [
  'anilistCredentials',
  'myanimelistCredentials',
  'myanimelistClientConfig',
  'myanimelistClientSecret',
  'trackerPrimary',
  'trackerMirror',
  'trackerFeatureSource'
] as const

/**
 * Tracker keys `get-setting` refuses too: the vault's blobs. With the plain
 * fallback (no keyring) a blob holds the token in clear, so an open read would
 * hand the renderer the AniList token. `myanimelistClientConfig` (only the
 * client ID) and the three choices stay readable.
 */
const GET_DENIED_KEYS = [
  'anilistCredentials',
  'myanimelistCredentials',
  'myanimelistClientSecret'
] as const

const TRACKER_AUTH_CHANNELS = `${CHANNELS.TRACKER_BEGIN_AUTH} and ${CHANNELS.TRACKER_COMPLETE_AUTH}, or ${CHANNELS.TRACKER_LOGOUT}`

/**
 * The keys `set-setting` refuses, derived from `ROOT_KEYS` rather than re-typed
 * (#450).
 *
 * `set-setting` writes whatever key the renderer names, which for these four is
 * a hole straight through the guard that owns them: each has a channel of its
 * own precisely because the store write is only half the operation. A bare
 * write moves the *effective* download root while `DownloadManager` keeps its
 * cached one — the split state #443 exists to remove, and `mkdirSync(…,
 * { recursive: true })` then recreates the abandoned root rather than failing,
 * so new files land where the UI never scans.
 *
 * Latent rather than live: #449 removed the last renderer caller (the
 * `autoSave('downloadDir', dir)` echo in `StorageTab.vue`). This stops the next
 * one. Spread from `ROOT_KEYS` so a fourth root key cannot be added to the
 * pickers' list and miss this one.
 */
const DENIED_KEYS = [
  ...ROOT_KEYS,
  'storageMode',
  ...TRACKER_SET_DENIED,
  // Capped and deduped by its own channel (#771); a bare write would skip both.
  'recentlyViewed',
  // Applied to every following request by its own channel (#801); a bare
  // write would persist a domain main never uses.
  'smotretDomain',
  // Learned by main while mpv plays, and capped there (#853).
  'anime4kLearned'
] as const

/**
 * The channel that owns each refused write, named in the error so the mistake
 * is self-diagnosing from the renderer's console.
 *
 * `Record` over `DENIED_KEYS[number]` rather than a loose object: a key added
 * to `ROOT_KEYS` lands in `DENIED_KEYS` and leaves this record incomplete, so
 * `npm run typecheck` is what asks for its channel.
 */
const OWNING_CHANNEL: Readonly<Record<(typeof DENIED_KEYS)[number], string>> = {
  // Guarded by `hasRootBoundWork()` and re-synced through `getDownloadDir()`
  // rather than with the picked path (#447).
  downloadDir: 'download:pick-dir',
  // Same guard, same re-sync — `hotStorageDir` is the advanced-mode input to
  // `getDownloadDir()` (#447).
  hotStorageDir: 'storage:pick-hot-dir',
  // Denied for a *different* reason than the other two, and not the re-sync:
  // `storage:pick-cold-dir` never calls `resync()` and #449 deliberately
  // leaves it unguarded, because a cold dir is a move target and not an input
  // to `getDownloadDir()`. It is an input to `missingConfiguredRoot()`, so
  // clearing it has to go through `storage:clear-root`, which forces
  // `autoMoveToCold` off with it — a switch left disabled and still `true`
  // re-arms itself the moment a new cold dir is picked. Do not "simplify" this
  // entry away on the grounds that the picker is unguarded.
  coldStorageDir: 'storage:pick-cold-dir, or storage:clear-root to clear it',
  // Refused outright while the manager has root-bound work, then re-synced
  // (#443) — the mode is an input to `getDownloadDir()`.
  storageMode: 'storage:set-mode',
  anilistCredentials: TRACKER_AUTH_CHANNELS,
  myanimelistCredentials: TRACKER_AUTH_CHANNELS,
  myanimelistClientConfig: CHANNELS.TRACKER_SET_CLIENT_CONFIG,
  myanimelistClientSecret: CHANNELS.TRACKER_SET_CLIENT_CONFIG,
  trackerPrimary: CHANNELS.TRACKER_SET_PRIMARY,
  trackerMirror: CHANNELS.TRACKER_SET_MIRROR,
  trackerFeatureSource: CHANNELS.TRACKER_SET_FEATURE_SOURCE,
  recentlyViewed: CHANNELS.RECENTLY_VIEWED_RECORD,
  smotretDomain: CHANNELS.SMOTRET_SET_DOMAIN,
  anime4kLearned: CHANNELS.MPV_FORGET_SHADER_LEVELS
}

/**
 * Looked up by the key's **first path segment**, not by the whole key.
 *
 * The store resolves dot paths, and `writePath` replaces any non-object node it
 * walks through with a fresh object (`src/main/store/index.ts`, dot-prop
 * `setProperty` semantics). So `set('storageMode.x', 'advanced')` does not
 * write some harmless leaf beside the mode — it overwrites `storageMode`
 * itself with `{ x: 'advanced' }`, which is a write to a denied key with none
 * of the re-sync, the exact outcome this denylist exists to prevent. An
 * exact-key match let it straight through (review of #453).
 *
 * The first segment is what the write lands on, so it is what decides. It is a
 * `Map` read on that segment rather than a `startsWith` scan over the denied
 * keys because the two are not the same test: `storageModeExtra` begins with a
 * denied key's text and is a different key, which stays writable.
 */
const REFUSED: ReadonlyMap<string, string> = new Map(
  DENIED_KEYS.map((key): [string, string] => [key, OWNING_CHANNEL[key]])
)

/**
 * The read-side refusals, looked up by the first path segment for the same
 * reason as `REFUSED`: `get('anilistCredentials.data')` would read the blob's
 * payload.
 */
const READ_REFUSED: ReadonlyMap<string, string> = new Map(
  GET_DENIED_KEYS.map((key): [string, string] => [key, OWNING_CHANNEL[key]])
)

export function register({ store, coldStorageService }: AppDeps): void {
  ipcMain.handle(CHANNELS.GET_SETTING, (_event, key: string) => {
    const owner = READ_REFUSED.get(key.split('.')[0])
    if (owner) throw new Error(`get-setting refuses '${key}' — it holds a secret owned by ${owner}`)
    if (key === 'downloadDir') return coldStorageService.getDownloadDir()
    return store.get(key)
  })

  ipcMain.handle(CHANNELS.SET_SETTING, (_event, key: string, value: unknown) => {
    // Throws rather than warning, which is the plan review's call (#450): a
    // `console.warn` in main is invisible to someone working in the renderer,
    // and staying invisible is how the `autoSave('downloadDir')` echo survived
    // until #449. Throwing rejects the `invoke`, which surfaces as an
    // unhandled rejection at the `void` call sites and throws into the `await`
    // ones. Only these four keys, the tracker keys, `recentlyViewed`, `smotretDomain` and `anime4kLearned` — and the dot paths that
    // land *on* them, see `REFUSED` — ever throw, so no unrelated setting
    // changes behaviour. `get-setting` still reads the four (the Storage tab
    // reads `storageMode` through it); it refuses only the vault's blobs.
    const owner = REFUSED.get(key.split('.')[0])
    if (owner) throw new Error(`set-setting refuses '${key}' — use ${owner}`)
    store.set(key, value)
  })
}
