/**
 * Integration test harness (Phase 7 PR 3, #140).
 *
 * Builds the minimum surface — in-memory storage, broadcast spy, stub HTTP
 * clients, stub download manager — needed to drive multi-service flows
 * without booting Electron. Each integration test composes only what it
 * needs from these helpers.
 *
 * This is intentionally NOT a full `App` controller reconstruction. Wiring
 * every service + router into a single fake makes the harness as complex as
 * the production it stands in for. The helpers below are small, targeted,
 * and composable — each integration test wires what it needs explicitly.
 *
 * `offline-world.ts` (#659) is the one composed builder: the offline scenario
 * matrix's "PC", built on `makeHarness` / `InMemoryStorage`. It constructs per
 * row only the services and routers that row's oracles and actions call, and
 * takes steps 3 and 4's deps from the production builders, so it stays a
 * fixture rather than a second `App`.
 */
import { vi } from 'vitest'
import type { AnyMock } from './any-mock'
import { InMemoryStorage } from './in-memory-storage'

export type BroadcastSpy = AnyMock

export interface Harness {
  store: InMemoryStorage
  broadcast: BroadcastSpy
  /** Returns the list of `(channel, ...args)` calls in arrival order. */
  broadcasts(): Array<{ channel: string; args: unknown[] }>
}

/**
 * Construct a fresh `Harness` with an empty in-memory store + a broadcast spy.
 * Tests then layer in services and stubs as needed.
 */
export function makeHarness(initialStore: Record<string, unknown> = {}): Harness {
  const store = new InMemoryStorage(initialStore)
  const broadcast = vi.fn()
  function broadcasts(): Array<{ channel: string; args: unknown[] }> {
    return broadcast.mock.calls.map(([channel, ...args]) => ({
      channel: channel as string,
      args
    }))
  }
  return { store, broadcast, broadcasts }
}

/**
 * Minimal stub for `SmotretApi`. Tests override the methods they care about;
 * un-overridden methods reject with a clear `not stubbed` error so missing
 * coverage is loud.
 */
export interface SmotretApiStub {
  searchSeries: AnyMock
  searchAnime: AnyMock
  getAnime: AnyMock
  getEpisode: AnyMock
  getEmbed: AnyMock
  getSubtitlesUrl: AnyMock
  getFallbackVideoUrl: AnyMock
  fetchSubtitleContent: AnyMock
  fetchPoster: AnyMock
  validateToken: AnyMock
  lookupByMalIds: AnyMock
}

function notStubbed(name: string): AnyMock {
  return vi.fn(async () => {
    throw new Error(`SmotretApi.${name} not stubbed for this integration test`)
  })
}

export function makeSmotretApiStub(): SmotretApiStub {
  return {
    searchSeries: notStubbed('searchSeries'),
    searchAnime: notStubbed('searchAnime'),
    getAnime: notStubbed('getAnime'),
    getEpisode: notStubbed('getEpisode'),
    getEmbed: notStubbed('getEmbed'),
    getSubtitlesUrl: vi.fn((id: number) => `https://stub/subs/${id}`),
    getFallbackVideoUrl: vi.fn(
      (id: number, height: number) => `https://stub/fallback/${id}/${height}`
    ),
    fetchSubtitleContent: notStubbed('fetchSubtitleContent'),
    fetchPoster: notStubbed('fetchPoster'),
    validateToken: notStubbed('validateToken'),
    lookupByMalIds: notStubbed('lookupByMalIds')
  }
}

/**
 * Minimal stub for `DownloadManager`. Covers the surface auto-downloader +
 * shikimori-sync use; expand as more integration coverage lands.
 */
export interface DownloadManagerStub {
  enqueue: AnyMock
  getEpisodeGroups: AnyMock
}

export function makeDownloadManagerStub(
  initialGroups: Array<{ animeId: number; episodeInt: string }> = []
): DownloadManagerStub {
  return {
    enqueue: vi.fn(async () => undefined),
    getEpisodeGroups: vi.fn(() => initialGroups)
  }
}

/**
 * Minimal stub of the shikimori HTTP module (`src/main/shikimori.ts`).
 * Integration tests that exercise services depending on shikimori HTTP
 * should `vi.mock('../../src/main/shikimori', ...)` and route through this.
 */
export interface ShikimoriClientStub {
  ensureFreshToken: AnyMock
  getUser: AnyMock
  getUserRate: AnyMock
  createUserRate: AnyMock
  updateUserRate: AnyMock
  getUserAnimeRates: AnyMock
  getAnimeDetails: AnyMock
  getFriends: AnyMock
  getFriendsRatesForAnime: AnyMock
}

export function makeShikimoriClientStub(): ShikimoriClientStub {
  return {
    ensureFreshToken: vi.fn(async () => 'access-token'),
    getUser: vi.fn(async () => ({ id: 1, nickname: 'a', avatar: '' })),
    getUserRate: vi.fn(async () => null),
    createUserRate: vi.fn(),
    updateUserRate: vi.fn(),
    getUserAnimeRates: vi.fn(async () => []),
    getAnimeDetails: vi.fn(),
    getFriends: vi.fn(async () => []),
    getFriendsRatesForAnime: vi.fn(async () => [])
  }
}
