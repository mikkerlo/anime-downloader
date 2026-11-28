// The Shikimori bridge's assertions (#694, #717): every Shikimori rate, queue
// and status broadcast goes out once, on its `tracker:*` channel, shaped with
// `trackerId: 'shikimori'`, and never on the `shikimori:*` channels #717
// removed. `raw` is what the emitter handed the bridge, read back from the
// event (the row, the rows, the drain status, `{ length }`).
import { expect } from 'vitest'
import { EVENT_CHANNELS } from '../../src/shared/ipc/channels'
import { shikimoriRateCache } from '../../src/main/trackers/shikimori.provider'
import type { CachedRateEntry } from '../../src/main/lib/shikimori-rate-cache'

export const TRACKER_EVENTS = {
  rateUpdated: EVENT_CHANNELS.TRACKER_RATE_UPDATED,
  ratesRefreshed: EVENT_CHANNELS.TRACKER_RATES_REFRESHED,
  syncStatus: EVENT_CHANNELS.TRACKER_SYNC_STATUS,
  offlineQueueChanged: EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED
}

/** The `shikimori:*` twins main sent until #717; nothing may send them now. */
export const REMOVED_SHIKIMORI_EVENTS = [
  'shikimori:rate-updated',
  'shikimori:rates-refreshed',
  'shikimori:sync-status',
  'shikimori:offline-queue-changed'
] as const

export interface ShikimoriEvent {
  /** The emitter's payload, as the bridge received it. */
  raw: unknown
  /** The `tracker:*` payload. */
  event: Record<string, unknown>
}

function rawOf(channel: string, event: Record<string, unknown>): unknown {
  switch (channel) {
    case EVENT_CHANNELS.TRACKER_RATE_UPDATED:
    case EVENT_CHANNELS.TRACKER_RATES_REFRESHED:
      return event.raw
    case EVENT_CHANNELS.TRACKER_SYNC_STATUS: {
      const { needsSetup: _needsSetup, ...status } = event.status as Record<string, unknown>
      return status
    }
    case EVENT_CHANNELS.TRACKER_OFFLINE_QUEUE_CHANGED:
      return { length: event.length }
    default:
      throw new Error(`not a Shikimori bridge channel: ${channel}`)
  }
}

/**
 * Every Shikimori `channel` event in `calls` (a broadcast mock's calls), in
 * order; fails if any removed `shikimori:*` twin was sent at all.
 */
export function eventsOf(calls: readonly unknown[][], channel: string): ShikimoriEvent[] {
  expect(
    calls.filter(([c]) => (REMOVED_SHIKIMORI_EVENTS as readonly unknown[]).includes(c)),
    'a removed shikimori:* broadcast'
  ).toEqual([])
  return calls
    .filter(
      ([c, payload]) =>
        c === channel && (payload as { trackerId?: unknown } | undefined)?.trackerId === 'shikimori'
    )
    .map(([, payload]) => {
      const event = payload as Record<string, unknown>
      return { raw: rawOf(channel, event), event }
    })
}

/** The one Shikimori `channel` event; fails unless there is exactly one. */
export function onlyEvent(calls: readonly unknown[][], channel: string): ShikimoriEvent {
  const events = eventsOf(calls, channel)
  expect(events, `${channel} emits`).toHaveLength(1)
  return events[0]
}

/** A Shikimori `tracker:rate-updated`: the row's normalized entry, and the row itself as `raw`. */
export function expectRateEvent({ raw, event }: ShikimoriEvent): void {
  expect(event).toEqual({
    trackerId: 'shikimori',
    entry: shikimoriRateCache.entryOf(raw as CachedRateEntry),
    raw
  })
}

/** A Shikimori `tracker:offline-queue-changed`: the length, and the overlay from `queue`. */
export function expectQueueEvent(
  { raw, event }: ShikimoriEvent,
  queuedAfter: Record<number, unknown>
): void {
  expect(event).toEqual({
    trackerId: 'shikimori',
    length: (raw as { length: number }).length,
    queuedAfter
  })
}
