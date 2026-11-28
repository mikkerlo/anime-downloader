// The Shikimori broadcast bridge (#694, epic #688). `index.ts` hands the
// Shikimori emitters (the sync service, the sync-runner, the routers'
// `AppDeps.broadcast` and the runner's wholesale refresh) this wrapped
// `broadcast` instead of the bare one. Those emitters send Shikimori's raw
// payloads (a cache row, the refreshed rows, the drain status, `{ length }`) on
// the four `tracker:*` channels, and the bridge shapes each into its `tracker:*`
// payload with `trackerId: 'shikimori'`, as AniList's bridge does. Every other
// channel passes through untouched, Shikimori's details broadcast included.
// Until #717 it also sent a `shikimori:*` twin first; that double-emit is gone.
// `docs/trackers.md` § The IPC surface describes the payloads.

import type { RateValues } from '../lib/shikimori-rate'
import type { CachedRateEntry } from '../lib/shikimori-rate-cache'
import type { TrackerDrainStatus } from '../services/trackers/sync'
import { shikimoriRateCache } from './shikimori.provider'

type Broadcast = (channel: string, ...args: unknown[]) => void

/** The four `tracker:*` broadcasts, passed in by `index.ts` (the emitter scan reads it there). */
export interface TrackerEventChannels {
  rateUpdated: string
  ratesRefreshed: string
  syncStatus: string
  offlineQueueChanged: string
}

export interface ShikimoriEventBridgeDeps {
  broadcast: Broadcast
  channels: TrackerEventChannels
  /** The Shikimori instance's "Needs setup", which `ShikiSyncStatus` doesn't carry. */
  needsSetup: () => boolean
  /** Read at emit time from the live queue, so a caller can't send a stale overlay. */
  queuedAfter: () => Record<number, RateValues>
  log?: Pick<Console, 'warn'>
}

export function createShikimoriEventBridge(deps: ShikimoriEventBridgeDeps): Broadcast {
  const { channels } = deps
  const log = deps.log ?? console
  const trackerId = 'shikimori' as const
  const entryOf = (row: CachedRateEntry) => shikimoriRateCache.entryOf(row)

  const shapes = new Map<string, (payload: unknown) => unknown>([
    [
      channels.rateUpdated,
      (row) => ({ trackerId, entry: entryOf(row as CachedRateEntry), raw: row })
    ],
    [
      channels.ratesRefreshed,
      (rows) => ({ trackerId, entries: (rows as CachedRateEntry[]).map(entryOf), raw: rows })
    ],
    [
      channels.syncStatus,
      (status) => ({
        trackerId,
        status: { ...(status as TrackerDrainStatus), needsSetup: deps.needsSetup() }
      })
    ],
    [
      channels.offlineQueueChanged,
      (payload) => ({
        trackerId,
        length: (payload as { length: number }).length,
        queuedAfter: deps.queuedAfter()
      })
    ]
  ])

  return (channel, ...args) => {
    const shape = shapes.get(channel)
    // Another tracker's event on `AppDeps.broadcast`, already shaped: never
    // Shikimori's, whose raw payloads (rows, a row array, the drain status,
    // `{ length }`) carry no `trackerId`.
    const shaped = typeof args[0] === 'object' && args[0] !== null && 'trackerId' in args[0]
    if (!shape || shaped) return deps.broadcast(channel, ...args)
    let payload: unknown
    try {
      payload = shape(args[0])
    } catch (err) {
      // A payload the mapping can't read must not throw into the emitter,
      // which is mid-write.
      log.warn(`[trackers] could not shape ${channel}:`, err)
      return
    }
    deps.broadcast(channel, payload)
  }
}
