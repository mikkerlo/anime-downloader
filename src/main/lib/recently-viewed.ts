// The local Recently viewed list (#771): the title pages the user opened,
// newest first, one row per title. Pure, so the IPC router only reads and
// writes `recentlyViewed`.

export const RECENTLY_VIEWED_MAX = 50

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

/** The `AnimeSearchResult` fields only, so a full `AnimeDetail` is never stored. */
export function pickSnapshot(anime: AnimeSearchResult): AnimeSearchResult {
  return {
    id: anime.id,
    title: anime.title,
    titles: anime.titles,
    posterUrlSmall: anime.posterUrlSmall,
    numberOfEpisodes: anime.numberOfEpisodes,
    type: anime.type,
    typeTitle: anime.typeTitle,
    year: anime.year,
    season: anime.season
  }
}

/**
 * Puts `entry` first with `viewedAt = now`, drops any older row for the same
 * title, and caps the list.
 */
export function upsert(
  list: readonly RecentlyViewedEntry[],
  entry: Omit<RecentlyViewedEntry, 'viewedAt'>,
  now: number,
  max = RECENTLY_VIEWED_MAX
): RecentlyViewedEntry[] {
  const head: RecentlyViewedEntry = {
    animeId: entry.animeId,
    malId: isId(entry.malId) ? entry.malId : null,
    anime: pickSnapshot(entry.anime),
    viewedAt: now
  }
  return [head, ...list.filter((e) => e.animeId !== entry.animeId)].slice(0, max)
}

/**
 * The list as the rail may trust it, whatever `config.json` holds: malformed
 * rows dropped, one row per title (the first wins), newest first, capped.
 */
export function normalize(list: unknown, max = RECENTLY_VIEWED_MAX): RecentlyViewedEntry[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<number>()
  const out: RecentlyViewedEntry[] = []
  for (const row of list as unknown[]) {
    if (!row || typeof row !== 'object') continue
    const r = row as Partial<RecentlyViewedEntry>
    if (!isId(r.animeId) || seen.has(r.animeId)) continue
    // Home keys, opens and removes a card by `anime.id`, so it must match.
    if (!r.anime || typeof r.anime !== 'object' || r.anime.id !== r.animeId) continue
    seen.add(r.animeId)
    out.push({
      animeId: r.animeId,
      malId: isId(r.malId) ? r.malId : null,
      anime: pickSnapshot(r.anime),
      viewedAt: typeof r.viewedAt === 'number' && Number.isFinite(r.viewedAt) ? r.viewedAt : 0
    })
  }
  return out.sort((a, b) => b.viewedAt - a.viewedAt).slice(0, max)
}
