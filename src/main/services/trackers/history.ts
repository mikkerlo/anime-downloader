// The user's own list history (#864, epic #688): one tracker's, one page at a
// time. `docs/trackers.md` § Activity history describes the rules.
//
// - A source is a connected tracker with `getHistory` in the capability matrix:
//   Shikimori and AniList, never MyAnimeList. Two trackers' histories are never
//   merged: each holds its own copy of what the app's sync wrote.
// - Every row leaves here as a typed action (`trackers/history-actions.ts`).
// - Page 1 is kept in the provider's display snapshot, for the user the fetch
//   began with. It is served stale offline and after a failed read, with
//   `hasMore: false`, since what follows it is unknown. Later pages are never
//   kept: they fail to `data: []` and an error.
// - `get` never throws for a failed read; a failed smotret lookup costs the join.

import { mergeNames } from '@shared/anime-title'
import { CAPABILITY_MATRIX, TRACKER_ORDER } from '@shared/trackers/feature-source'
import { trackerTitleUrl } from '@shared/trackers/title-links'
import type { AnimeSearchResult } from '../../smotret-api'
import type { ShikiUserHistoryRow } from '../../shikimori'
import type { StorageService } from '../../store/types'
import type { ShikimoriSyncService } from '../shikimori-sync'
import type { AniListSnapshots } from '../../trackers/anilist/calendar'
import {
  namesOf,
  titleOf,
  type AniListHistoryRow,
  type AniListProvider
} from '../../trackers/anilist/provider'
import { freshResult, staleResult } from '../../trackers/display-snapshots'
import { anilistHistoryAction, parseShikimoriHistory } from '../../trackers/history-actions'
import { TRACKER_KEYS } from '../../trackers/keys'
import { isConnected } from '../../trackers/primary'
import type { ShikimoriProvider } from '../../trackers/shikimori.provider'

export interface TrackerHistoryDeps {
  store: StorageService
  shikimori: {
    provider: Pick<ShikimoriProvider, 'auth' | 'getHistory'>
    sync: Pick<ShikimoriSyncService, 'getCachedHistory' | 'setCachedHistory'>
  }
  /** Unset: AniList is never a source. */
  anilist?: {
    provider: Pick<AniListProvider, 'auth' | 'getHistory'>
    snapshots: Pick<AniListSnapshots, 'get' | 'put'>
  }
  lookupByMalIds: (malIds: number[]) => Promise<Record<number, AnimeSearchResult>>
  isOffline: () => boolean
  log?: Pick<Console, 'warn'>
}

export interface TrackerHistory {
  /** The connected history sources, in `TRACKER_ORDER`. */
  sources(): TrackerId[]
  get(trackerId: TrackerId, page: number): Promise<TrackerHistoryResult>
}

export function emptyHistory(trackerId: TrackerId, page: number): TrackerHistoryResult {
  return {
    trackerId,
    page,
    data: [],
    hasMore: false,
    fetchedAt: null,
    stale: false,
    status: 'ok'
  }
}

export function shikimoriHistoryEntry(row: ShikiUserHistoryRow): TrackerHistoryEntry {
  return {
    source: 'shikimori',
    id: row.id,
    createdAt: row.createdAt,
    action: parseShikimoriHistory(row.description),
    malId: row.malId,
    animeName: row.animeName,
    names: row.names,
    animeImage: row.animeImage,
    smotretAnime: null,
    titleUrl: trackerTitleUrl('shikimori', row.malId)
  }
}

/** One AniList activity as a history row, or null when it can't be shown. */
export function anilistHistoryEntry(row: AniListHistoryRow): TrackerHistoryEntry | null {
  const media = row.media
  if (typeof row.id !== 'number' || typeof row.createdAt !== 'number') return null
  if (typeof media?.id !== 'number') return null
  const malId = typeof media.idMal === 'number' ? media.idMal : null
  return {
    source: 'anilist',
    id: row.id,
    createdAt: new Date(row.createdAt * 1000).toISOString(),
    action: anilistHistoryAction(row.status, row.progress),
    malId,
    animeName: titleOf(media),
    names: namesOf(media),
    animeImage: media.coverImage?.large ?? '',
    smotretAnime: null,
    titleUrl: trackerTitleUrl('anilist', malId ?? 0, media.id)
  }
}

interface FetchedPage {
  entries: TrackerHistoryEntry[]
  hasMore: boolean
  userId: number
}

const USER_KEYS = { shikimori: 'shikimoriUser', anilist: 'anilistUser' } as const
type HistorySource = keyof typeof USER_KEYS

export function createTrackerHistory(deps: TrackerHistoryDeps): TrackerHistory {
  const { store } = deps
  const log = deps.log ?? console
  const sh = deps.shikimori
  const al = deps.anilist
  // Shikimori's wordings the parser didn't know, digits as N: one line each.
  const unknownSeen = new Set<string>()

  function isSource(id: TrackerId): id is HistorySource {
    return (
      CAPABILITY_MATRIX.getHistory[id] &&
      isConnected(store, id) &&
      (id === 'shikimori' || (id === 'anilist' && !!al))
    )
  }

  const currentUserId = (id: HistorySource): number | undefined =>
    (store.get(USER_KEYS[id]) as { id?: number } | null | undefined)?.id

  function noteUnknown(entries: readonly TrackerHistoryEntry[]): void {
    for (const { action } of entries) {
      if (action.kind !== 'other') continue
      const pattern = action.text.replace(/\d+/g, 'N')
      if (unknownSeen.has(pattern)) continue
      unknownSeen.add(pattern)
      log.warn(`[shikimori] history: unknown description "${pattern}"`)
    }
  }

  async function fetchPage(id: HistorySource, page: number): Promise<FetchedPage> {
    if (id === 'shikimori') {
      const session = await sh.provider.auth()
      const { rows, hasMore } = await sh.provider.getHistory(session, page)
      const entries = rows.map(shikimoriHistoryEntry)
      noteUnknown(entries)
      return { entries, hasMore, userId: session.userId }
    }
    if (!al) throw new Error(`${id} has no history`)
    const session = await al.provider.auth()
    const { rows, hasMore } = await al.provider.getHistory(session, page)
    const entries = rows.flatMap((row) => {
      const entry = anilistHistoryEntry(row)
      return entry ? [entry] : []
    })
    return { entries, hasMore, userId: session.userId }
  }

  async function withSmotret(entries: TrackerHistoryEntry[]): Promise<TrackerHistoryEntry[]> {
    const byId = new Map(entries.map((e) => [e.id, e]))
    const unique = [...byId.values()]
    const malIds = [...new Set(unique.flatMap((e) => (e.malId === null ? [] : [e.malId])))]
    let malMap: Record<number, AnimeSearchResult> = {}
    if (malIds.length > 0) {
      try {
        malMap = await deps.lookupByMalIds(malIds)
      } catch (err) {
        log.warn('[trackers] history: the smotret lookup failed:', err)
      }
    }
    return unique.map((e) => {
      const smotretAnime = e.malId === null ? null : (malMap[e.malId] ?? null)
      return { ...e, names: mergeNames(smotretAnime?.titles, e.names), smotretAnime }
    })
  }

  function cached(id: HistorySource): { data: TrackerHistoryEntry[]; fetchedAt: number } | null {
    return id === 'shikimori' ? sh.sync.getCachedHistory() : (al?.snapshots.get('history') ?? null)
  }

  function keep(id: HistorySource, userId: number, data: TrackerHistoryEntry[]): number {
    if (id === 'shikimori') return sh.sync.setCachedHistory(userId, data).fetchedAt
    const fetchedAt = Date.now()
    al?.snapshots.put('history', { data, fetchedAt, userId })
    return fetchedAt
  }

  // A failed or refused read: page 1 falls back to the snapshot.
  function fallback(
    id: HistorySource,
    page: number,
    state: TrackerFriendsSourceState
  ): TrackerHistoryResult {
    const base = { trackerId: id, page, hasMore: false, ...state }
    return page === 1
      ? { ...base, ...staleResult(cached(id)) }
      : { ...base, data: [], fetchedAt: null, stale: false }
  }

  async function get(trackerId: TrackerId, page: number): Promise<TrackerHistoryResult> {
    if (!isSource(trackerId)) return emptyHistory(trackerId, page)
    // Read at the end: this very read can be what ended the session.
    const state = (error?: string): TrackerFriendsSourceState => {
      if (store.get(TRACKER_KEYS[trackerId].sessionExpired) === true) {
        return { status: 'error', error: error ?? 'Session expired', sessionExpired: true }
      }
      return error === undefined ? { status: 'ok' } : { status: 'error', error }
    }
    if (deps.isOffline()) {
      return fallback(trackerId, page, state(page === 1 ? undefined : 'You are offline'))
    }
    try {
      const fetched = await fetchPage(trackerId, page)
      const data = await withSmotret(fetched.entries)
      // An account switch while this ran: the old user's rows, neither kept nor shown.
      if (currentUserId(trackerId) !== fetched.userId) return emptyHistory(trackerId, page)
      const fetchedAt = page === 1 ? keep(trackerId, fetched.userId, data) : Date.now()
      return {
        trackerId,
        page,
        hasMore: fetched.hasMore,
        ...freshResult({ data, fetchedAt }),
        ...state()
      }
    } catch (err) {
      log.warn(`[trackers] ${trackerId} history page ${page} failed:`, err)
      return fallback(trackerId, page, state(err instanceof Error ? err.message : String(err)))
    }
  }

  return { sources: () => TRACKER_ORDER.filter(isSource), get }
}
