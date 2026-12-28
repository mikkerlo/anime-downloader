// Planning a Shared Library export (#574): the title → translation → episode
// tree of what is on this PC, each selected item resolved to its files, and
// how the chosen folder is treated (the target table in docs/shared-library.md).

import * as path from 'path'
import { titleNames } from '../../lib/anime-record'
import type { FileCheckResult } from '../../lib/episode-file-scan'
import type { DownloadedEpisodesMap } from '../../lib/downloaded-episodes'
import { discoverLibraries } from '../../lib/shared-library/discover'
import { LAYOUT_MINORS, itemKey } from '../../lib/shared-library/format'
import { libraryFolderName } from '../../lib/shared-library/naming'
import { readLibrary } from '../../lib/shared-library/read'
import {
  isOwnedBy,
  isTrackerOwner,
  sameOwner,
  type OwnerAccounts
} from '../../lib/shared-library/owner'
import { SEPARATE_NEWER_MINOR } from '@shared/shared-library-export'

export const DEFAULT_LIBRARY_NAME = 'Anime Library'

/** What planning reads from this PC. */
export interface PlanSource {
  downloadedEpisodes: () => DownloadedEpisodesMap
  /**
   * The title's record: `downloadedAnime`, then `library`, then the cached
   * details, then `recentAnimeMeta`.
   */
  anime: (animeId: number) => AnimeSearchResult | null
  /**
   * Every record the store holds for the title, in the same order, so
   * `anime`'s is first (`animeRecordsFrom`). The resolver searches all their
   * names (#674).
   */
  records: (animeId: number) => AnimeSearchResult[]
  /**
   * The title's auto-download subscription name (`subscriptionNameFrom`), the
   * folder its auto-downloads land in: tried after every record's names, and
   * only when they give at least one (#676).
   */
  subscriptionName: (animeId: number) => string | null
  /**
   * Whether `downloadedAnime` has the title. A missing entry of a title
   * without one is stale and left out of the tree (#655).
   */
  hasDownloadedRecord: (animeId: number) => boolean
  /** The cached details (`animeCache`), for the episode list and the meta snapshot. */
  detail: (animeId: number) => AnimeDetail | null
  /** The hot + cold scan the episode list uses (`scanEpisodeFilesAsync`). */
  scanEpisodeFiles: (animeName: string) => Promise<FileCheckResult>
  sanitizeFilename: (name: string) => string
  /** The translation's merge status; `merging` and `deferred` are skipped. */
  mergeStatus: (translationId: number) => string | null
  /** A file's size, or null when it isn't there. */
  fileSize: (p: string) => Promise<number | null>
  /** The cached episode data (`animeCache[animeId]`), for pre-fetch (#577). */
  cache?: (animeId: number) => PlanCacheEntry | null
}

/** What pre-fetch (#577) reads from `animeCache[animeId]`. */
export interface PlanCacheEntry {
  /** By episode id. */
  episodes: Record<number, EpisodeDetail>
  /** Probed video heights by translation id: never sizes. */
  qualityProbes: Record<number, number>
}

export const STALE_EPISODE_LIST = 'Open the title once online to refresh'

/** One selected item, resolved on disk. */
export interface ResolvedItem {
  key: string
  animeId: number
  episodeInt: string
  translationId: number
  translationType: string
  author: string
  quality: number
  /** The local title name the files were found under (the naming rule's title). */
  title: string
  label: string
  videoPath: string
  /** `.mkv` or `.mp4`. */
  ext: string
  videoSize: number
  /** The `.ass` of an unmerged `.mp4` + `.ass` pair. */
  subtitlePath: string | null
  subtitleSize: number
}

const BUSY = new Set(['merging', 'deferred'])

/** A title's name in the drive's manifest: the importing PC can use it as the folder name. */
export function manifestTitle(anime: AnimeSearchResult | null, animeId: number): string {
  return titleNames(anime)[0] ?? `Anime ${animeId}`
}

function parseKey(key: string): ExportSelectionItem | null {
  const parts = key.split(':')
  if (parts.length !== 3) return null
  const animeId = Number(parts[0])
  const translationId = Number(parts[2])
  if (!Number.isSafeInteger(animeId) || animeId <= 0 || !Number.isSafeInteger(translationId)) {
    return null
  }
  if (!parts[1]) return null
  return { animeId, episodeInt: parts[1], translationId }
}

const episodeOrder = (a: string, b: string): number => {
  const d = Number(a) - Number(b)
  return Number.isNaN(d) || d === 0 ? a.localeCompare(b) : d
}

/** Resolves one `downloadedEpisodes` entry on disk, across hot and cold. */
export function createResolver(
  src: PlanSource
): (sel: ExportSelectionItem) => Promise<ResolvedItem | 'missing' | 'busy'> {
  // One plan call scans each title folder once.
  const scans = new Map<string, Promise<FileCheckResult>>()
  const scan = (name: string): Promise<FileCheckResult> => {
    let p = scans.get(name)
    if (!p) {
      p = src.scanEpisodeFiles(name).catch(() => ({}))
      scans.set(name, p)
    }
    return p
  }
  return async (sel) => {
    const key = itemKey(sel)
    const entry = src.downloadedEpisodes()[key]
    if (!entry) return 'missing'
    if (BUSY.has(src.mergeStatus(sel.translationId) ?? '')) return 'busy'
    const names: string[] = []
    for (const r of src.records(sel.animeId)) {
      for (const n of titleNames(r)) if (!names.includes(n)) names.push(n)
    }
    const sub = src.subscriptionName(sel.animeId)
    if (sub && names.length > 0 && !names.includes(sub)) names.push(sub)
    const label = episodeLabel(src.detail(sel.animeId), sel.episodeInt)
    const author = src.sanitizeFilename(entry.author)
    for (const name of names) {
      const base = src.sanitizeFilename(`${name} - ${sel.episodeInt.padStart(2, '0')}`)
      const files = (await scan(name))[base] ?? []
      const hit = files.find((f) => f.author === author) ?? files.find((f) => !f.author)
      if (!hit) continue
      const videoSize = await src.fileSize(hit.filePath)
      if (videoSize === null) continue
      let subtitlePath: string | null = null
      let subtitleSize = 0
      if (hit.type === 'mp4') {
        const ass = hit.filePath.replace(/\.mp4$/, '.ass')
        const size = await src.fileSize(ass)
        if (size !== null) {
          subtitlePath = ass
          subtitleSize = size
        }
      }
      return {
        key,
        animeId: sel.animeId,
        episodeInt: sel.episodeInt,
        translationId: sel.translationId,
        translationType: entry.translationType,
        author: entry.author,
        quality: entry.quality,
        title: name,
        label,
        videoPath: hit.filePath,
        ext: `.${hit.type}`,
        videoSize,
        subtitlePath,
        subtitleSize
      }
    }
    return 'missing'
  }
}

export function episodeLabel(detail: AnimeDetail | null, episodeInt: string): string {
  const ep = detail?.episodes?.find((e) => e.episodeInt === episodeInt)
  return ep?.episodeFull || `Episode ${episodeInt}`
}

/** The tree for `animeIds` (every title with a downloaded episode when null). */
export async function buildTree(
  src: PlanSource,
  animeIds: number[] | null
): Promise<{ titles: ExportTreeTitle[]; resolved: Map<string, ResolvedItem> }> {
  const byTitle = new Map<number, ExportSelectionItem[]>()
  for (const key of Object.keys(src.downloadedEpisodes())) {
    const sel = parseKey(key)
    if (!sel) continue
    if (animeIds && !animeIds.includes(sel.animeId)) continue
    const list = byTitle.get(sel.animeId) ?? []
    list.push(sel)
    byTitle.set(sel.animeId, list)
  }
  const ids = animeIds ?? [...byTitle.keys()]
  const resolve = createResolver(src)
  const resolved = new Map<string, ResolvedItem>()
  const titles: ExportTreeTitle[] = []
  for (const animeId of ids) {
    const anime = src.anime(animeId)
    const detail = src.detail(animeId)
    const translations = new Map<number, ExportTreeTranslation>()
    const sels = (byTitle.get(animeId) ?? []).sort((a, b) =>
      episodeOrder(a.episodeInt, b.episodeInt)
    )
    const kept: ExportSelectionItem[] = []
    for (const sel of sels) {
      const entry = src.downloadedEpisodes()[itemKey(sel)]
      const r = await resolve(sel)
      if (r === 'missing' && !src.hasDownloadedRecord(animeId)) continue
      kept.push(sel)
      let tr = translations.get(sel.translationId)
      if (!tr) {
        tr = {
          translationId: sel.translationId,
          author: entry.author,
          translationType: entry.translationType,
          quality: entry.quality,
          episodes: []
        }
        translations.set(sel.translationId, tr)
      }
      const key = itemKey(sel)
      if (typeof r === 'object') resolved.set(key, r)
      tr.episodes.push({
        key,
        episodeInt: sel.episodeInt,
        label: episodeLabel(detail, sel.episodeInt),
        state: typeof r === 'object' ? 'ready' : r,
        size: typeof r === 'object' ? r.videoSize + r.subtitleSize : 0,
        unmerged: typeof r === 'object' && r.subtitlePath !== null
      })
    }
    const downloaded = new Set(kept.map((s) => s.episodeInt))
    const cache = src.cache?.(animeId) ?? null
    const siblings = [...resolved.values()].filter((r) => r.animeId === animeId)
    const durations = translationDurations(cache)
    const preferred = preferredTranslation(
      sels.map((s) => src.downloadedEpisodes()[itemKey(s)]).filter((e) => e !== undefined)
    )
    const notDownloaded = (detail?.episodes ?? [])
      .filter((e) => !downloaded.has(e.episodeInt))
      .map((e): ExportNotDownloaded => {
        const options = prefetchOptions(cache, e.id, preferred, siblings, durations)
        return {
          episodeInt: e.episodeInt,
          label: e.episodeFull || `Episode ${e.episodeInt}`,
          options,
          unavailable: options.length === 0 ? STALE_EPISODE_LIST : null
        }
      })
    if (translations.size === 0 && notDownloaded.length === 0) continue
    titles.push({
      animeId,
      name: manifestTitle(anime ?? detail, animeId),
      translations: [...translations.values()].sort((a, b) => a.author.localeCompare(b.author)),
      notDownloaded
    })
  }
  if (!animeIds) titles.sort((a, b) => a.name.localeCompare(b.name))
  return { titles, resolved }
}

/**
 * Seconds from a cached `Translation.duration`: plain seconds (`"1420.5"`) or
 * a clock (`"24:00"`, `"1:02:03"`, the API fixtures' form); null when it's
 * neither, or not positive.
 */
export function durationSeconds(duration: string | undefined): number | null {
  if (typeof duration !== 'string' || duration.trim() === '') return null
  const parts = duration.trim().split(':')
  if (parts.length > 3) return null
  let n = 0
  for (const p of parts) {
    const v = Number(p)
    if (p.trim() === '' || !Number.isFinite(v) || v < 0) return null
    n = n * 60 + v
  }
  return n > 0 ? n : null
}
const seconds = durationSeconds

/** Every cached translation's duration, by translation id. */
function translationDurations(cache: PlanCacheEntry | null): Map<number, number> {
  const out = new Map<number, number>()
  for (const ep of Object.values(cache?.episodes ?? {})) {
    for (const tr of ep.translations ?? []) {
      const s = seconds(tr.duration)
      if (s !== null) out.set(tr.id, s)
    }
  }
  return out
}

/** The title's downloaded translation (`type` + author), the most common one. */
function preferredTranslation(
  entries: { translationType: string; author: string }[]
): { type: string; author: string } | null {
  const counts = new Map<string, { type: string; author: string; n: number }>()
  for (const e of entries) {
    const k = `${e.translationType}\u0000${e.author}`
    const c = counts.get(k) ?? { type: e.translationType, author: e.author, n: 0 }
    c.n++
    counts.set(k, c)
  }
  let best: { type: string; author: string; n: number } | null = null
  for (const c of counts.values()) if (!best || c.n > best.n) best = c
  return best ? { type: best.type, author: best.author } : null
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2)
}

/**
 * A not-downloaded episode's size in `author`'s translation (#577), from the
 * title's downloaded episodes by the same author: their bytes per second times
 * this one's duration, else their median size, else unknown. `qualityProbes`
 * holds heights and is never read here.
 */
export function estimatePrefetchSize(
  author: string,
  duration: number | null,
  siblings: readonly ResolvedItem[],
  durations: ReadonlyMap<number, number>
): number | null {
  const same = siblings.filter((r) => r.author === author)
  if (same.length === 0) return null
  const timed = same.filter((r) => durations.has(r.translationId))
  if (duration !== null && timed.length > 0) {
    let bytes = 0
    let secs = 0
    for (const r of timed) {
      bytes += r.videoSize + r.subtitleSize
      secs += durations.get(r.translationId)!
    }
    return Math.round((bytes / secs) * duration)
  }
  return median(same.map((r) => r.videoSize + r.subtitleSize))
}

/**
 * The cached translations a not-downloaded episode can be pre-fetched in
 * (#577), one per type and author, at its best height; the title's downloaded
 * translation (by type and author, as the detail page picks) first.
 */
export function prefetchOptions(
  cache: PlanCacheEntry | null,
  episodeId: number,
  preferred: { type: string; author: string } | null,
  siblings: readonly ResolvedItem[],
  durations: ReadonlyMap<number, number>
): ExportPrefetchOption[] {
  const ep = cache?.episodes?.[episodeId]
  if (!ep) return []
  const height = (tr: Translation): number => cache?.qualityProbes?.[tr.id] ?? tr.height
  const best = new Map<string, Translation>()
  for (const tr of ep.translations ?? []) {
    if (tr.isActive !== 1) continue
    const k = `${tr.type}\u0000${tr.authorsSummary}`
    const had = best.get(k)
    if (!had || height(tr) > height(had)) best.set(k, tr)
  }
  const rank = (tr: Translation): number => {
    if (!preferred) return 2
    if (tr.type === preferred.type && tr.authorsSummary === preferred.author) return 0
    return tr.type === preferred.type ? 1 : 2
  }
  return [...best.values()]
    .sort((a, b) => rank(a) - rank(b) || height(b) - height(a))
    .map((tr) => ({
      translationId: tr.id,
      translationType: tr.type,
      author: tr.authorsSummary,
      height: height(tr),
      sizeBytes: estimatePrefetchSize(tr.authorsSummary, seconds(tr.duration), siblings, durations)
    }))
}

/** The target classification, by the table in docs/shared-library.md. */
export interface ClassifiedTarget {
  kind: ExportTargetKind
  /** The mode the export runs in: an `own-metadata` target is always With metadata. */
  mode: ExportMode
  root: string
  libraryName: string
  ownerNickname?: string
  blocked: string | null
  /** The manifest at `root` (`add`, `upgrade`, `own-metadata`), for the present items and the job's base. */
  manifest: SharedLibraryManifest | null
  /**
   * The owner a With metadata export writes (#714): the pick, or an own
   * library's owner when it keeps it. Null when none can be written.
   */
  writeOwner: ManifestOwner | null
  /** The owner of the library the target names (`own-metadata`, `other-owner`), for the picker (#714). */
  targetOwner?: ManifestOwner
  /** Why a Videos-only library wasn't offered for a takeover (#714). */
  separateReason?: string
}

export type ManifestOwner = SharedLibraryOwner | SharedLibraryTrackerOwner

/** Who exports (#714). */
export interface ClassifyWho {
  /** Every connected account: a library any of them owns is this user's own. */
  accounts: OwnerAccounts
  /** The owner a new With metadata library gets (the pick), as written; null when none can be. */
  owner: ManifestOwner | null
  /**
   * No explicit pick: an own library at the picked folder whose owner is one
   * of these keeps that owner (the dialog preselects it), instead of `owner`.
   */
  keep?: readonly ManifestOwner[]
}

export interface ClassifyOptions {
  /** `videos` by default. */
  mode?: ExportMode
  /** Whether this PC uses `libraryId` through a local claim (S7a #578's `attachedLibraries[id].claim`). */
  claimed?: (libraryId: string) => boolean
  /** "Create a separate library instead" (#714): a Videos-only library is never taken over. */
  sibling?: boolean
}

/**
 * How exporting into `dir` with library name `name` works: the library root is
 * `dir` itself when it holds a library, otherwise `<dir>/<name>`.
 */
export async function classifyTarget(
  dir: string,
  name: string,
  who: ClassifyWho,
  pathExists: (p: string) => Promise<boolean>,
  opts: ClassifyOptions = {}
): Promise<ClassifiedTarget> {
  const mode = opts.mode ?? 'videos'
  const libName = name.trim() || DEFAULT_LIBRARY_NAME
  const atDir = (await discoverLibraries(dir)).includes(dir)
  const root = atDir ? dir : path.join(dir, libraryFolderName(libName))
  const read = await readLibrary(root)
  if (read.status === 'none') {
    return {
      kind: 'new',
      mode,
      root,
      libraryName: libName,
      blocked: null,
      manifest: null,
      writeOwner: who.owner
    }
  }
  const m = read.manifest
  // Owned by any of this PC's accounts, by `(provider, userId)` (#714).
  const isOwn = (x: SharedLibraryManifest): boolean =>
    x.mode === 'metadata' && isOwnedBy(x.owner, who.accounts)
  // With no explicit pick, an own library keeps its owner when it's offered.
  const keeps = m !== null && isOwn(m) && (who.keep ?? []).some((k) => sameOwner(k, m.owner))
  const pick = keeps ? m.owner : who.owner
  // The picked account's library: the same owner in the same layout, so a
  // hand-written v2 `provider: 'shikimori'` library is never a Shikimori pick's.
  const isPicked = (x: SharedLibraryManifest): boolean =>
    x.mode === 'metadata' && pick !== null && sameOwner(x.owner, pick)
  // An AniList or MAL owner makes the library v2: a takeover rewrites it (#714).
  const v2Pick = mode === 'metadata' && isTrackerOwner(pick)
  // T13a's writer refuses a takeover that changes major from a newer v1 minor.
  let newerMinor = false
  const canTakeOver = (x: SharedLibraryManifest): boolean => {
    const ok = !v2Pick || x.layoutVersion === 2 || x.layoutMinor <= LAYOUT_MINORS[x.layoutVersion]
    if (!ok) newerMinor = true
    return ok
  }
  // A Videos-only library: added to in Videos only, taken over With metadata.
  const videosOnly: 'add' | 'upgrade' = mode === 'metadata' ? 'upgrade' : 'add'
  const parent = atDir ? path.dirname(dir) : dir
  const base = { mode, blocked: null, writeOwner: pick }

  // The siblings `<name>`, `<name> (2)`, … in order. The first Videos-only
  // library among them is the one an earlier export made (anyone may add to a
  // library with no owner), so a re-export adds to it (With metadata: takes it
  // over) and `present` applies, unless `skipVideos`; With metadata, the
  // picked account's own library there is the one an earlier export made too.
  // A free name ends the search with a new library; anything else (another
  // account's, a claimed or foreign library, a read-only one, or a plain
  // folder) is skipped.
  async function siblings(
    kind: ExportTargetKind,
    extra: Pick<ClassifiedTarget, 'ownerNickname' | 'targetOwner'>,
    skipVideos: boolean
  ): Promise<ClassifiedTarget> {
    for (let n = 1; ; n++) {
      const sibling = path.join(parent, libraryFolderName(n === 1 ? libName : `${libName} (${n})`))
      if (!(await pathExists(sibling))) {
        return { ...base, ...extra, kind, root: sibling, libraryName: libName, manifest: null }
      }
      const s = await readLibrary(sibling)
      if (s.status !== 'ok') continue
      const found = (k: ExportTargetKind): ClassifiedTarget => ({
        ...base,
        ...extra,
        kind: k,
        root: sibling,
        libraryName: s.manifest.name ?? path.basename(sibling),
        manifest: s.manifest
      })
      if (s.manifest.mode === 'videos' && s.manifest.owner === null) {
        if (!skipVideos && canTakeOver(s.manifest)) return found(videosOnly)
        continue
      }
      if (mode === 'metadata' && isPicked(s.manifest)) {
        return { ...found('own-metadata'), targetOwner: s.manifest.owner! }
      }
    }
  }

  // With a v2 pick the picked account's own sibling is looked for first, past
  // every Videos-only one, so "separate" is found again on a re-export (#714).
  async function search(
    kind: ExportTargetKind,
    extra: Pick<ClassifiedTarget, 'ownerNickname' | 'targetOwner'>
  ): Promise<ClassifiedTarget> {
    const separate = mode === 'metadata' && opts.sibling === true
    if (v2Pick && !separate) {
      const mine = await siblings(kind, extra, true)
      if (mine.kind === 'own-metadata') return mine
    }
    const t = await siblings(kind, extra, separate)
    return newerMinor ? { ...t, separateReason: SEPARATE_NEWER_MINOR } : t
  }

  if (m !== null && m.mode === 'metadata' && m.owner !== null && !isOwn(m)) {
    // Claimed or foreign: never written.
    const kind = opts.claimed?.(m.libraryId) ? 'claimed' : 'foreign'
    return search(kind, { ownerNickname: m.owner.nickname || 'another user' })
  }
  if (m !== null && m.mode === 'metadata' && m.owner !== null && !isPicked(m)) {
    // Another of this PC's accounts owns it (#714): never written, and its
    // owner never changed; the export goes into a library next to it. Gated on
    // the library, not the request: a Videos only export would otherwise be
    // routed into it as `own-metadata`, and a v2 one written before #715.
    return search('other-owner', {
      ownerNickname: m.owner.nickname || 'another account',
      targetOwner: m.owner
    })
  }
  const existingName = m?.name ?? path.basename(root)
  if (read.status === 'read-only') {
    return {
      ...base,
      kind: 'read-only',
      root,
      libraryName: existingName,
      blocked: read.message,
      manifest: null
    }
  }
  if (read.manifest.mode === 'metadata') {
    // A Videos only add is routed here: it would widen titles[] with no state.
    return {
      ...base,
      kind: 'own-metadata',
      mode: 'metadata',
      root,
      libraryName: existingName,
      manifest: read.manifest,
      ...(read.manifest.owner ? { targetOwner: read.manifest.owner } : {})
    }
  }
  if (mode === 'metadata' && (v2Pick || opts.sibling === true)) {
    // "Separate", or a takeover the writer would refuse: the picked account's
    // library next to it, or a new one at the first free name, never this one.
    if (opts.sibling === true || !canTakeOver(read.manifest)) {
      const t = await siblings('new', {}, true)
      return newerMinor ? { ...t, separateReason: SEPARATE_NEWER_MINOR } : t
    }
    // A v2 pick's own library next to it first; only without one, the
    // takeover (with the v2 warning) or "separate".
    const mine = await siblings('new', {}, true)
    if (mine.kind === 'own-metadata') return mine
  }
  return {
    ...base,
    kind: videosOnly,
    root,
    libraryName: existingName,
    manifest: read.manifest
  }
}

/**
 * Whether `item` is the `.mkv` an export merged from `local`'s pair (#623).
 * Its `source` counts only while it describes this very file: an older PC's
 * rewrite carries it back by `itemKey` onto whatever that PC wrote.
 */
function mergedFrom(item: SharedLibraryItem, local: ResolvedItem): boolean {
  const s = item.source
  return (
    s !== undefined &&
    s.outputSize === item.size &&
    local.subtitlePath !== null &&
    s.size === local.videoSize &&
    s.subtitleSize === local.subtitleSize
  )
}

/**
 * The keys the library already has, each as `'same'` (the same size as the
 * local video) or `'merged'` (the `.mkv` an export merged from the local pair).
 * It doesn't depend on the merge choice or the codec.
 */
export function presence(
  manifest: SharedLibraryManifest | null,
  resolved: ReadonlyMap<string, ResolvedItem>
): Map<string, 'same' | 'merged'> {
  const out = new Map<string, 'same' | 'merged'>()
  if (!manifest) return out
  for (const item of manifest.items) {
    const key = itemKey(item)
    const local = resolved.get(key)
    if (!local) continue
    if (local.videoSize === item.size) out.set(key, 'same')
    else if (mergedFrom(item, local)) out.set(key, 'merged')
  }
  return out
}

/** Keys the library already has: the same size as the local video, or merged from the local pair. */
export function presentKeys(
  manifest: SharedLibraryManifest | null,
  resolved: ReadonlyMap<string, ResolvedItem>
): string[] {
  return [...presence(manifest, resolved).keys()]
}
