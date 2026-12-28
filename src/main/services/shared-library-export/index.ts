// Export to a Shared Library, Videos only (S6a #574). One job runs at a time;
// jobs persist under `userData/export-jobs/<jobId>.json`, keyed by the
// library's `libraryId`, and an unfinished job shows as paused at boot.
// docs/shared-library.md ("Export") describes the flow.

import { randomUUID } from 'crypto'
import { promises as fsp } from 'fs'
import * as path from 'path'
import {
  LOG_IN_FOR_METADATA,
  OWNER_NOT_OFFERED,
  fitsFreeSpace,
  mergedBytes,
  metadataLibraryName,
  requiredBytes,
  takeoverUnconfirmed,
  type ExportMergeChoice
} from '@shared/shared-library-export'
import type { MergeStatus } from '../../download-manager'
import { animeRecordsFrom, subscriptionNameFrom } from '../../lib/anime-record'
import type { FileCheckResult } from '../../lib/episode-file-scan'
import type { DownloadedEpisodesMap } from '../../lib/downloaded-episodes'
import { CAPS, itemKey } from '../../lib/shared-library/format'
import {
  createMountCandidates,
  type MountCandidates
} from '../../lib/shared-library/mount-candidates'
import { ownerAccountsOf, ownerOf } from '../../lib/shared-library/owner'
import type { absoluteOverflow } from '../../lib/shared-library/paths'
import { createLibrary, writeManifest } from '../../lib/shared-library/write'
import { connectedAccounts, resolvePrimary, type ConnectedAccount } from '../../trackers/primary'
import type { PlayerPresenceService } from '../player-presence'
import { TOO_LARGE_REASON, nodeFs, type ExportFs } from './copy'
import { createFsTypeProbe, type FsTypeProbe } from './fs-type-probe'
import {
  ExportJob,
  jobFiles,
  type ExportMerger,
  type ExportStateWriter,
  type JobItem,
  type JobRecord,
  type PrefetchJobDeps,
  type PrefetchRecord
} from './job'
import {
  createWriteProbe,
  preflight,
  type FolderProbe,
  type PreflightDeps,
  type PreflightResult
} from './preflight'
import { rootsWithId } from './locate'
import {
  buildTree,
  classifyTarget,
  createResolver,
  DEFAULT_LIBRARY_NAME,
  manifestTitle,
  presence,
  presentKeys,
  STALE_EPISODE_LIST,
  type ManifestOwner,
  type PlanCacheEntry,
  type PlanSource,
  type ResolvedItem
} from './plan'
import { PREFETCH_TICK_MS, type PrefetchRow } from './prefetch-readiness'
import {
  NEEDS_INTERNET,
  TOKEN_REQUIRED,
  enqueuePrefetch,
  prefetchAnime,
  prefetchGate,
  type PrefetchPick
} from './prefetch-request'
import { buildMeta } from './snapshot'

export const JOBS_DIR = 'export-jobs'

export interface ExportStore {
  get(key: string): unknown
  /** Pre-fetch (#577) writes `downloadedAnime`. */
  set(key: string, value: unknown): void
}

/** The download queue a pre-fetch (#577) enqueues into and waits on. */
export interface ExportDownloads {
  enqueue: (requests: DownloadRequest[]) => Promise<void>
  getItem: (id: string) => PrefetchRow | null
  isMergeCycleActive: () => boolean
  hasHeldMerge: () => boolean
  /** Listener lists (#574): each returns its unsubscribe. */
  onVideoDownloaded: (cb: () => void) => () => void
  onMergeComplete: (cb: () => void) => () => void
}

export interface SharedLibraryExportDeps {
  userDataDir: string
  store: ExportStore
  /** The hot + cold scan the episode list uses (`scanEpisodeFilesAsync`). */
  scanEpisodeFiles: (animeName: string) => Promise<FileCheckResult>
  sanitizeFilename: (name: string) => string
  /** The title's name to show in labels (`shownTitle`, #859); its name on disk by default. */
  shownName?: (animeId: number, nameOnDisk: string) => string
  mergeStatus: (translationId: number) => string | null
  presence: Pick<PlayerPresenceService, 'isOpen' | 'onRelease'>
  actor: () => SharedLibraryActor
  broadcast: (job: ExportJobView) => void
  /** After each manifest write into `root` (#616); never awaited. */
  onLibraryWritten?: (libraryId: string, root: string) => void | Promise<void>
  /** This PC's ffmpeg (`checkFfmpeg`, #576); without it, Merge into MKV is off. */
  ffmpegCheck?: () => Promise<{ available: boolean; encoders: string[] }>
  /** The download manager's merge (#576); without it, Merge into MKV is off. */
  merger?: ExportMerger
  /** The download queue (#577); without it, not-downloaded episodes can't be pre-fetched. */
  downloads?: ExportDownloads
  /** S9's library leg (`SyncRunner.runExport`): a With metadata job's state step (S6e #586). */
  writeLibraryState?: ExportStateWriter
  /** `isMergeExpected` after `ffmpegStatus.get()` (#577, #592), read at every evaluation. */
  mergeExpected?: () => Promise<boolean>
  /** The offline service (#567): offline, nothing is pre-fetched. */
  isOffline?: () => boolean
  /** The download roots, hot first (#577): where pre-fetched files land and are looked for. */
  downloadRoots?: () => string[]
  /** The pre-fetch tick (#577); 3 s by default. */
  prefetchTickMs?: number
  candidates?: MountCandidates
  xfs?: Partial<ExportFs>
  /** The target's filesystem type (#575); the per-OS commands by default. */
  fsTypeProbe?: FsTypeProbe
  /** The preflight's write probe (#575); a `wx` probe file by default. */
  writeProbe?: (dir: string) => Promise<void>
  /** Whether a path is an existing folder (preflight's nearest existing ancestor). */
  isDirectory?: (p: string) => Promise<boolean>
  /** S5's `absoluteOverflow`; injectable so a test can spy on the call. */
  overflow?: typeof absoluteOverflow
  platform?: NodeJS.Platform
  /**
   * The trackers the owner picker offers (#714): every tracker by default
   * (#715). A test seam: production passes nothing.
   */
  ownerProviders?: readonly TrackerId[]
  checkpointEvery?: number
  retryMs?: number
  throttleMs?: number
  newId?: () => string
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface SharedLibraryExportService {
  /** Loads persisted jobs; an unfinished one shows as paused. */
  init(): Promise<void>
  plan(req: ExportPlanRequest): Promise<ExportPlan>
  start(req: ExportStartRequest): Promise<ExportStartResult>
  pause(jobId: string): Promise<ExportJobView | null>
  resume(jobId: string): Promise<ExportJobView | null>
  /** Cancels a running job; on a finished one, dismisses it. */
  cancel(jobId: string): Promise<ExportJobView | null>
  list(): ExportJobView[]
  /** "Locate…": accepts `dir` only when it (or a folder one level below) holds the job's library. */
  locate(jobId: string, dir: string): Promise<{ ok: true } | { ok: false; reason: string }>
  /** Resolves when the job's current run stops (tests). */
  settled(jobId: string): Promise<void>
}

const TERMINAL: ReadonlySet<ExportJobStatus> = new Set(['completed', 'cancelled', 'failed'])

export function createSharedLibraryExportService(
  deps: SharedLibraryExportDeps
): SharedLibraryExportService {
  const xfs: ExportFs = { ...nodeFs, ...deps.xfs }
  const candidates = deps.candidates ?? createMountCandidates()
  const now = deps.now ?? Date.now
  const throttleMs = deps.throttleMs ?? 250
  const jobsDir = path.join(deps.userDataDir, JOBS_DIR)
  const jobs = new Map<string, ExportJob>()
  const lastEmit = new Map<string, { at: number; status: ExportJobStatus }>()
  const trailing = new Map<string, ReturnType<typeof setTimeout>>()
  const writes = new Map<string, Promise<void>>()

  const get = <T>(key: string): T => deps.store.get(key) as T
  const animeRecords = (id: number): AnimeSearchResult[] => animeRecordsFrom(deps.store, id)
  const animeRecord = (id: number): AnimeSearchResult | null => animeRecords(id)[0] ?? null
  const detail = (id: number): AnimeDetail | null =>
    get<Record<string, { animeDetail?: AnimeDetail | null }>>('animeCache')?.[id]?.animeDetail ??
    null
  const fileSize = async (p: string): Promise<number | null> => {
    try {
      return (await xfs.stat(p)).size
    } catch {
      return null
    }
  }
  const source: PlanSource = {
    downloadedEpisodes: () => get<DownloadedEpisodesMap>('downloadedEpisodes') ?? {},
    anime: animeRecord,
    records: animeRecords,
    subscriptionName: (id) => subscriptionNameFrom(deps.store, id),
    hasDownloadedRecord: (id) => !!get<Record<string, unknown>>('downloadedAnime')?.[id],
    detail,
    scanEpisodeFiles: deps.scanEpisodeFiles,
    sanitizeFilename: deps.sanitizeFilename,
    mergeStatus: deps.mergeStatus,
    fileSize,
    cache: (id) => {
      const e = get<Record<string, Partial<PlanCacheEntry> | undefined>>('animeCache')?.[id]
      return e ? { episodes: e.episodes ?? {}, qualityProbes: e.qualityProbes ?? {} } : null
    }
  }
  const pathExists = async (p: string): Promise<boolean> => (await fileSize(p)) !== null
  // With metadata needs an account the picker offers (S6e #586, #714):
  // `<provider>User`, which an expired session keeps and only logout clears.
  // Any tracker's account since #715.
  const offered: readonly TrackerId[] = deps.ownerProviders ?? ['shikimori', 'anilist', 'mal']
  const owners = (): ConnectedAccount[] =>
    connectedAccounts(deps.store).filter((a) => offered.includes(a.provider))
  /** The primary when it is offered, else the first offered account. */
  const defaultOwner = (list: ConnectedAccount[]): ConnectedAccount | null => {
    const primary = resolvePrimary(deps.store)
    return list.find((a) => a.provider === primary) ?? list[0] ?? null
  }
  /** The request's owner when it is offered, else the default. */
  const pickOf = (req: { owner?: TrackerId }, list: ConnectedAccount[]): ConnectedAccount | null =>
    list.find((a) => a.provider === req.owner) ?? defaultOwner(list)
  // A Shikimori owner is written as v1, as before; any other as v2 (#713).
  const asOwner = (a: ConnectedAccount): ManifestOwner =>
    a.provider === 'shikimori'
      ? { shikimoriId: Number(a.userId), nickname: a.nickname }
      : { provider: a.provider, userId: a.userId, nickname: a.nickname }
  const claimed = (libraryId: string): boolean => {
    const rec = get<Record<string, AttachedLibraryRecord> | undefined>('attachedLibraries')?.[
      libraryId
    ]
    return !!(rec?.claim || rec?.trackerClaim)
  }
  /** The request's mode, and its name with the With metadata default: the picked owner's. */
  const modeAndName = (req: {
    mode?: ExportMode
    name: string
    owner?: TrackerId
  }): { mode: ExportMode; name: string } => {
    const mode = req.mode ?? 'videos'
    const nickname = pickOf(req, owners())?.nickname
    const fallback =
      mode === 'metadata' && nickname ? metadataLibraryName(nickname) : DEFAULT_LIBRARY_NAME
    return { mode, name: req.name.trim() || fallback }
  }
  const classify = (
    dir: string,
    req: { mode?: ExportMode; name: string; owner?: TrackerId; sibling?: boolean }
  ) => {
    const { mode, name } = modeAndName(req)
    const list = owners()
    const pick = pickOf(req, list)
    return classifyTarget(
      dir,
      name,
      {
        accounts: ownerAccountsOf(connectedAccounts(deps.store)),
        owner: pick ? asOwner(pick) : null,
        // No explicit pick: an own library keeps its owner, when it's offered.
        ...(req.owner === undefined ? { keep: list.map(asOwner) } : {})
      },
      pathExists,
      { mode, claimed, ...(req.sibling === true ? { sibling: true } : {}) }
    )
  }

  // Pre-fetch (#577): online, with a token, and with a download queue to enqueue into.
  const gate = (): ExportPrefetchGate =>
    prefetchGate({
      canEnqueue: deps.downloads !== undefined,
      offline: deps.isOffline?.() ?? false,
      token: get('token')
    })
  const GATE_REASON: Record<Exclude<ExportPrefetchGate, 'ok'>, string> = {
    offline: `${NEEDS_INTERNET}: the episodes that aren’t downloaded can’t be fetched now.`,
    'no-token': TOKEN_REQUIRED,
    unavailable: 'This PC can’t download episodes for an export.'
  }
  const hotRoot = (): string | null => deps.downloadRoots?.()[0] ?? null

  /** Where a pre-fetched item's files are, by the names `enqueue` gives them. */
  // A pre-fetched item's files (#577): the one place both the readiness
  // decision and the copy learn what is on disk, so the two can't disagree.
  // An `.mkv` in either root wins (step 4); else the `.mp4`, hot first, with
  // the `.ass` beside it. No `downloadedEpisodes` entry is needed.
  async function findPrefetchFiles(p: PrefetchRecord): Promise<{
    mkv: { path: string; size: number } | null
    mp4: { path: string; size: number; ass: { path: string; size: number } | null } | null
  }> {
    const base = `${deps.sanitizeFilename(`${p.animeName} - ${p.episodeInt.padStart(2, '0')}`)} [${deps.sanitizeFilename(p.author)}]`
    let mkv: { path: string; size: number } | null = null
    let mp4: { path: string; size: number; ass: { path: string; size: number } | null } | null =
      null
    for (const root of deps.downloadRoots?.() ?? []) {
      const dir = path.join(root, deps.sanitizeFilename(p.animeName))
      const at = (ext: string): string => path.join(dir, `${base}.${ext}`)
      if (!mkv) {
        const size = await fileSize(at('mkv'))
        if (size !== null) mkv = { path: at('mkv'), size }
      }
      if (!mp4) {
        const size = await fileSize(at('mp4'))
        if (size !== null) {
          const assSize = await fileSize(at('ass'))
          mp4 = {
            path: at('mp4'),
            size,
            ass: assSize === null ? null : { path: at('ass'), size: assSize }
          }
        }
      }
    }
    return { mkv, mp4 }
  }

  async function resolvePrefetch(p: PrefetchRecord): Promise<ResolvedItem | 'missing' | 'busy'> {
    if (['merging', 'deferred'].includes(deps.mergeStatus(p.translationId) ?? '')) return 'busy'
    const { mkv, mp4 } = await findPrefetchFiles(p)
    const quality =
      deps.downloads?.getItem(`video-${p.translationId}`)?.quality ??
      source.downloadedEpisodes()[p.key]?.quality ??
      0
    const common = {
      key: p.key,
      animeId: p.animeId,
      episodeInt: p.episodeInt,
      translationId: p.translationId,
      translationType: p.translationType,
      author: p.author,
      quality,
      title: p.animeName,
      label: p.label
    }
    if (mkv) {
      return {
        ...common,
        videoPath: mkv.path,
        ext: '.mkv',
        videoSize: mkv.size,
        subtitlePath: null,
        subtitleSize: 0
      }
    }
    if (mp4) {
      return {
        ...common,
        videoPath: mp4.path,
        ext: '.mp4',
        videoSize: mp4.size,
        subtitlePath: mp4.ass?.path ?? null,
        subtitleSize: mp4.ass?.size ?? 0
      }
    }
    return 'missing'
  }

  const downloads = deps.downloads
  const prefetchDeps: PrefetchJobDeps | undefined = downloads && {
    row: (id) => downloads.getItem(id),
    mergeStatus: (tr) => deps.mergeStatus(tr) as MergeStatus | null,
    mergeExpected: deps.mergeExpected ?? (async () => false),
    mergeInFlight: () => downloads.isMergeCycleActive() || downloads.hasHeldMerge(),
    files: async (p) => {
      const { mkv, mp4 } = await findPrefetchFiles(p)
      return { mkv: mkv !== null, video: mp4 !== null }
    },
    resolve: resolvePrefetch,
    isOffline: () => deps.isOffline?.() ?? false,
    now,
    onVideoDownloaded: (cb) => downloads.onVideoDownloaded(cb),
    onMergeComplete: (cb) => downloads.onMergeComplete(cb),
    tickMs: deps.prefetchTickMs ?? PREFETCH_TICK_MS
  }

  const preflightDeps: PreflightDeps = {
    xfs,
    isDirectory:
      deps.isDirectory ??
      (async (p) => {
        try {
          return (await fsp.stat(p)).isDirectory()
        } catch {
          return false
        }
      }),
    fsTypeProbe: deps.fsTypeProbe ?? createFsTypeProbe({ platform: deps.platform }),
    writeProbe: deps.writeProbe ?? createWriteProbe(xfs),
    platform: deps.platform ?? process.platform,
    now,
    ...(deps.overflow ? { overflow: deps.overflow } : {})
  }
  // The dialog's probes, one per folder while it is open (its `session`). Start never reads it.
  let probes: { session: string; cache: Map<string, Promise<FolderProbe>> } | null = null
  const probeCache = (
    session: string | undefined
  ): Map<string, Promise<FolderProbe>> | undefined => {
    if (session === undefined) return undefined
    if (probes?.session !== session) probes = { session, cache: new Map() }
    return probes.cache
  }

  /** This PC's merge support (#576): ffmpeg found, and a merger wired. */
  async function mergeSupport(): Promise<ExportMergeSupport> {
    const off: ExportMergeSupport = { available: false, encoders: [] }
    if (!deps.ffmpegCheck || !deps.merger) return off
    try {
      const info = await deps.ffmpegCheck()
      return info.available ? { available: true, encoders: [...info.encoders] } : off
    } catch {
      return off
    }
  }

  /** The merge choice a request makes on this PC: Merge needs ffmpeg, else pairs are copied as-is. */
  function mergeChoice(
    unmerged: ExportUnmergedMode | undefined,
    codec: string | undefined,
    support: ExportMergeSupport
  ): ExportMergeChoice & { codec: string } {
    const merge = unmerged === 'merge' && support.available
    const c = merge ? (codec ?? 'copy') : 'copy'
    return { merge, reencode: c !== 'copy', codec: c }
  }

  /** Whether `r` is merged into an MKV under `choice`: an unmerged pair, with Merge on. */
  const merges = (r: ResolvedItem, choice: ExportMergeChoice): boolean =>
    choice.merge && r.subtitlePath !== null

  /** The preflight of copying `items` into `root`, where `existing` are the library's other items. */
  function runPreflight(
    items: readonly ResolvedItem[],
    root: string,
    existing: readonly Pick<SharedLibraryItem, 'path' | 'subtitlePath'>[],
    choice: ExportMergeChoice,
    cache?: Map<string, Promise<FolderProbe>>
  ): Promise<PreflightResult> {
    return preflight(
      {
        items: items.map((r) => {
          // A merged pair is one `.mkv` of about the pair's size (#576); a
          // re-encode's size is unknown until it is written.
          const merged = merges(r, choice)
          return {
            key: r.key,
            size: merged ? r.videoSize + r.subtitleSize : Math.max(r.videoSize, r.subtitleSize),
            ...(merged && choice.reencode ? { reencode: true } : {}),
            naming: {
              animeId: r.animeId,
              episodeInt: r.episodeInt,
              translationId: r.translationId,
              title: r.title,
              author: r.author,
              ext: merged ? '.mkv' : r.ext,
              subtitle: !merged && r.subtitlePath !== null
            }
          }
        }),
        existing
      },
      { root },
      cache ? { ...preflightDeps, probeCache: cache } : preflightDeps
    )
  }

  function publicPreflight(p: PreflightResult): ExportPreflight {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { named, ...rest } = p
    return rest
  }

  async function freeBytes(dir: string): Promise<number | null> {
    try {
      const s = await xfs.statfs(dir)
      return s.bavail * s.bsize
    } catch {
      return null
    }
  }

  async function persist(rec: JobRecord): Promise<void> {
    const prev = writes.get(rec.jobId) ?? Promise.resolve()
    const next = prev.then(async () => {
      await fsp.mkdir(jobsDir, { recursive: true })
      const file = path.join(jobsDir, `${rec.jobId}.json`)
      await fsp.writeFile(`${file}.tmp`, JSON.stringify(rec, null, 2))
      await fsp.rename(`${file}.tmp`, file)
    })
    writes.set(
      rec.jobId,
      next.catch((err) => console.error('[export] could not save the job:', err))
    )
    return next.catch((err) => console.error('[export] could not save the job:', err))
  }

  function view(job: ExportJob): ExportJobView {
    const rec = job.rec
    const files = jobFiles(rec)
    // `name` is the folder on the drive; labels show the title's name (#859).
    const titleName = new Map(
      rec.titles.map((t) => [t.animeId, deps.shownName?.(t.animeId, t.name) ?? t.name])
    )
    const label = (key: string): string => {
      // A pre-fetched item is in `items` only once it is planned (#577).
      const item = rec.items.find((i) => i.key === key) ?? rec.prefetch?.find((p) => p.key === key)
      if (!item) return key
      return `${titleName.get(item.animeId) ?? item.animeId} — ${item.label}`
    }
    return {
      jobId: rec.jobId,
      libraryId: rec.libraryId,
      libraryName: rec.libraryName,
      root: rec.root,
      status: rec.status,
      filesDone: files.filter((f) => rec.doneFiles[f.rel]).length,
      filesTotal: files.length,
      bytesDone: job.bytesDone(),
      // A merged file's size is known only once it's written (#576): done files count as written.
      bytesTotal: files.reduce((n, f) => n + (rec.doneFiles[f.rel]?.size ?? f.size), 0),
      current: rec.current ? label(rec.current.key) : null,
      merge: job.mergeState(),
      failed: Object.entries(rec.failed).map(([key, reason]) => ({
        key,
        label: label(key),
        reason
      })),
      skipped: Object.entries(rec.skipped ?? {}).map(([key, s]) => ({
        key,
        label: `${titleName.get(s.animeId) ?? s.animeId} — ${s.label}`,
        reason: s.reason
      })),
      missing: rec.missing,
      prefetch: job.prefetchView().map((p) => ({ ...p, label: label(p.key) })),
      note: rec.note,
      error: rec.error,
      createdAt: rec.createdAt,
      ...(rec.mode ? { mode: rec.mode, phase: rec.phase ?? 'copy' } : {})
    }
  }

  function emit(job: ExportJob): void {
    const id = job.rec.jobId
    const t = trailing.get(id)
    if (t) clearTimeout(t)
    trailing.delete(id)
    lastEmit.set(id, { at: now(), status: job.rec.status })
    deps.broadcast(view(job))
  }

  function update(job: ExportJob): void {
    const id = job.rec.jobId
    const last = lastEmit.get(id)
    if (!last || last.status !== job.rec.status || now() - last.at >= throttleMs) {
      emit(job)
      return
    }
    if (!trailing.has(id))
      trailing.set(
        id,
        setTimeout(() => emit(job), throttleMs)
      )
  }

  // A fresh resolver (and scan) per file: the source is re-resolved just
  // before its copy, so a hot → cold auto-move during the job is followed.
  const resolve = (item: ExportSelectionItem): ReturnType<ReturnType<typeof createResolver>> =>
    createResolver(source)(item)

  function makeJob(rec: JobRecord): ExportJob {
    const job: ExportJob = new ExportJob(rec, {
      xfs,
      presence: deps.presence,
      actor: deps.actor,
      resolve,
      snapshot: (animeId) => {
        const poster = path.join(deps.userDataDir, 'poster-cache', `${animeId}.jpg`)
        return {
          meta: buildMeta(animeId, detail(animeId), animeRecord(animeId)),
          posterFile: poster
        }
      },
      candidates,
      persist,
      update: () => update(job),
      checkpointEvery: deps.checkpointEvery ?? 10,
      onLibraryWritten: deps.onLibraryWritten,
      merger: deps.merger,
      ...(prefetchDeps ? { prefetch: prefetchDeps } : {}),
      ...(deps.writeLibraryState ? { writeState: deps.writeLibraryState } : {}),
      retryMs: deps.retryMs ?? 10_000,
      setTimer: deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
    })
    jobs.set(rec.jobId, job)
    return job
  }

  function runJob(job: ExportJob): void {
    void job.run()
  }

  function busyJob(except?: string): ExportJob | null {
    for (const job of jobs.values()) {
      if (job.rec.jobId === except) continue
      if (job.isActive()) return job
    }
    return null
  }

  async function plan(req: ExportPlanRequest): Promise<ExportPlan> {
    const { titles, resolved } = await buildTree(source, req.animeIds)
    const merge = await mergeSupport()
    const hot = hotRoot()
    const list = owners()
    const def = defaultOwner(list)
    const prefetch = {
      prefetch: gate(),
      localFree: hot === null ? null : await freeBytes(hot),
      canExportMetadata: list.length > 0,
      nickname: def?.nickname ?? null,
      owners: list.map(
        (a): ExportOwnerOption => ({
          provider: a.provider,
          nickname: a.nickname,
          olderVersions: a.provider === 'shikimori'
        })
      ),
      defaultOwner: def?.provider ?? null
    }
    if (!req.target) return { titles, target: null, preflight: null, merge, ...prefetch }
    const t = await classify(req.target, req)
    const there = presence(t.manifest, resolved)
    const present = [...there.keys()]
    let pf: ExportPreflight | null = null
    if (!t.blocked) {
      // Every ready item the target doesn't have; the dialog narrows it to the selection.
      const candidates = [...resolved.values()].filter((r) => !there.has(r.key))
      const keys = new Set(candidates.map((r) => r.key))
      const existing = (t.manifest?.items ?? []).filter((i) => !keys.has(itemKey(i)))
      pf = publicPreflight(
        await runPreflight(
          candidates,
          t.root,
          existing,
          mergeChoice(req.unmerged, req.codec, merge),
          probeCache(req.session)
        )
      )
    }
    return {
      titles,
      merge,
      ...prefetch,
      preflight: pf,
      target: {
        dir: req.target,
        root: t.root,
        kind: t.kind,
        mode: t.mode,
        libraryName: t.libraryName,
        ...(t.ownerNickname !== undefined ? { ownerNickname: t.ownerNickname } : {}),
        ...(t.targetOwner
          ? {
              owner: {
                provider: ownerOf(t.targetOwner)!.provider,
                nickname: t.targetOwner.nickname ?? null
              }
            }
          : {}),
        ...(t.separateReason ? { separateReason: t.separateReason } : {}),
        blocked: t.blocked,
        free: await freeBytes(req.target),
        present,
        presentMerged: present.filter((k) => there.get(k) === 'merged'),
        presentMissing: onDriveMissing(titles, t.manifest)
      }
    }
  }

  /**
   * Not-downloaded episodes the library already has (#577), as the item keys
   * of their options it holds. The key alone decides: there is no local file
   * to compare sizes with, which is what `presence` does for a downloaded one.
   */
  function onDriveMissing(
    titles: readonly ExportTreeTitle[],
    manifest: SharedLibraryManifest | null
  ): string[] {
    if (!manifest) return []
    const there = new Set(manifest.items.map(itemKey))
    const out: string[] = []
    for (const t of titles) {
      for (const e of t.notDownloaded) {
        for (const o of e.options) {
          const key = itemKey({
            animeId: t.animeId,
            episodeInt: e.episodeInt,
            translationId: o.translationId
          })
          if (there.has(key)) out.push(key)
        }
      }
    }
    return out
  }

  async function start(req: ExportStartRequest): Promise<ExportStartResult> {
    const other = busyJob()
    if (other) return { ok: false, reason: `Another export is running (${other.rec.libraryName}).` }
    const ids = [...new Set([...req.selection, ...(req.prefetch ?? [])].map((s) => s.animeId))]
    // The picked owner must be connected and offered (#714).
    if (req.owner !== undefined && !owners().some((a) => a.provider === req.owner)) {
      return { ok: false, reason: OWNER_NOT_OFFERED }
    }
    const { titles, resolved } = await buildTree(source, ids)
    const t = await classify(req.target, req)
    if (t.blocked) return { ok: false, reason: t.blocked }
    const owner = t.writeOwner
    if (t.mode === 'metadata' && owner === null) return { ok: false, reason: LOG_IN_FOR_METADATA }
    if (t.kind === 'upgrade' && !req.confirmTakeover) {
      return { ok: false, reason: takeoverUnconfirmed(t.libraryName) }
    }
    // With metadata into a library that exists, the state step merges even
    // when there is nothing new to copy.
    const mergeOnly = t.mode === 'metadata' && t.manifest !== null

    const keys = [...new Set(req.selection.map((s) => itemKey(s)))]
    const manifestKeys = new Set((t.manifest?.items ?? []).map(itemKey))
    // Pre-fetch (#577): each not-downloaded episode, in the cached translation picked.
    const picks: PrefetchPick[] = []
    const picked = new Set<string>()
    for (const p of req.prefetch ?? []) {
      const key = itemKey(p)
      if (picked.has(key) || keys.includes(key)) continue
      picked.add(key)
      // Already on the drive (exported earlier, deleted here since): never
      // downloaded again, counted or written over.
      if (manifestKeys.has(key)) continue
      // Downloaded since the dialog opened: exported like any downloaded item.
      if (resolved.has(key)) {
        keys.push(key)
        continue
      }
      const title = titles.find((x) => x.animeId === p.animeId)
      const ep = title?.notDownloaded.find((e) => e.episodeInt === p.episodeInt)
      const option = ep?.options.find((o) => o.translationId === p.translationId)
      if (!ep || !option || !prefetchAnime(get, p.animeId)) {
        return {
          ok: false,
          reason: `${title?.name ?? `Anime ${p.animeId}`} — ${ep?.label ?? `Episode ${p.episodeInt}`}: ${STALE_EPISODE_LIST}.`
        }
      }
      picks.push({ animeId: p.animeId, episodeInt: p.episodeInt, label: ep.label, option })
    }
    if (picks.length > 0) {
      const g = gate()
      if (g !== 'ok') return { ok: false, reason: GATE_REASON[g] }
    }

    const present = new Set(presentKeys(t.manifest, resolved))
    const ready = keys.map((k) => resolved.get(k)).filter((r) => r !== undefined)
    const missing = keys.length - ready.length
    const notThere = ready.filter((r) => !present.has(r.key))
    if (notThere.length === 0 && picks.length === 0 && !mergeOnly) {
      return { ok: false, reason: 'Nothing to copy: the library already has every selected item.' }
    }
    const notThereKeys = new Set(notThere.map((r) => r.key))
    const existing = (t.manifest?.items ?? []).filter((i) => !notThereKeys.has(itemKey(i)))

    // Merge into MKV (#576) needs this PC's ffmpeg; without it pairs are
    // copied as they are. The codec is `copy` unless the request names one.
    const support = await mergeSupport()
    const choice = mergeChoice(req.unmerged, req.codec, support)
    if (choice.merge && choice.reencode && !support.encoders.includes(choice.codec)) {
      return { ok: false, reason: `This PC’s ffmpeg can’t encode with ${choice.codec}.` }
    }

    // Probed again here, never from the dialog's cache: the stick may have
    // been swapped or write-protected since the plan.
    const pf = await runPreflight(notThere, t.root, existing, choice)
    if (!pf.ok) return { ok: false, reason: pf.blockers.join(' ') }
    const skippedKeys = new Set(pf.skipped)
    const toCopy = notThere.filter((r) => !skippedKeys.has(r.key))
    if (toCopy.length === 0 && picks.length === 0 && notThere.length > 0) {
      return {
        ok: false,
        reason:
          'Nothing to copy: every selected file is over 4 GB, which this FAT32 drive can’t hold.'
      }
    }
    // A pre-fetched item counts with its estimate, on the target and on this
    // PC; one of unknown size counts nowhere, and its copy checks the real size.
    const prefetchBytes = picks.reduce((n, p) => n + (p.option.sizeBytes ?? 0), 0)
    const bytes =
      prefetchBytes +
      toCopy.reduce(
        (n, r) =>
          n +
          (merges(r, choice)
            ? mergedBytes(r.videoSize + r.subtitleSize, choice.reencode)
            : r.videoSize + r.subtitleSize),
        0
      )
    const free = await freeBytes(req.target)
    if (!fitsFreeSpace(bytes, free)) {
      return {
        ok: false,
        reason: `Not enough free space: the export needs ${requiredBytes(bytes)} bytes, the drive has ${free}.`
      }
    }
    const hot = hotRoot()
    const localFree = picks.length > 0 && hot !== null ? await freeBytes(hot) : null
    if (!fitsFreeSpace(prefetchBytes, localFree)) {
      return {
        ok: false,
        reason: `Not enough free space on this PC: the downloads need ${requiredBytes(prefetchBytes)} bytes, ${hot} has ${localFree}.`
      }
    }
    if (existing.length + toCopy.length + picks.length > CAPS.items) {
      return { ok: false, reason: `A library holds at most ${CAPS.items} items.` }
    }

    // Preflight named the items it kept, by S5's rule, in this order.
    const named = pf.named
    const actor = deps.actor()
    let libraryId: string
    if (t.manifest) {
      const m = t.manifest
      libraryId = m.libraryId
      if (t.kind === 'upgrade') {
        // The takeover (owner decision 9): one manifest write, `owner` from
        // null to this user and `mode` to `metadata`; S5's writer accepts it
        // only on a library with no owner. The state follows after the copy.
        try {
          await writeManifest(
            t.root,
            {
              libraryId,
              ...(m.name !== undefined ? { name: m.name } : {}),
              owner,
              mode: 'metadata',
              titles: m.titles,
              items: m.items,
              ...(m.naming ? { naming: m.naming } : {})
            },
            actor,
            m.generation,
            { takeover: true }
          )
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err)
          return { ok: false, reason: `Couldn’t take over '${t.libraryName}': ${why}.` }
        }
      }
    } else {
      libraryId = (deps.newId ?? randomUUID)()
      // The identity is on the drive before the first file is copied: With
      // metadata, an owned library with no state yet (`stateGeneration: null`).
      await createLibrary(
        t.root,
        {
          libraryId,
          name: t.libraryName,
          owner: t.mode === 'metadata' ? owner : null,
          mode: t.mode,
          titles: [],
          items: []
        },
        actor
      )
    }

    const items: JobItem[] = toCopy.map((r, i) => ({
      key: r.key,
      animeId: r.animeId,
      episodeInt: r.episodeInt,
      translationId: r.translationId,
      translationType: r.translationType,
      author: r.author,
      quality: r.quality,
      label: r.label,
      path: named[i].path,
      ...(named[i].subtitlePath !== undefined ? { subtitlePath: named[i].subtitlePath } : {}),
      renamed: named[i].renamed,
      ...(merges(r, choice)
        ? { videoSize: r.videoSize + r.subtitleSize, subtitleSize: 0, merge: true }
        : { videoSize: r.videoSize, subtitleSize: r.subtitleSize })
    }))
    // Through the existing download path; they stay on this PC afterwards,
    // and cancelling the export leaves them queued.
    const enqueued =
      picks.length > 0 && downloads
        ? await enqueuePrefetch({ store: deps.store, enqueue: downloads.enqueue }, picks)
        : []
    const prefetch: PrefetchRecord[] = enqueued.map(({ pick, request }) => ({
      key: itemKey(request),
      animeId: request.animeId,
      episodeInt: request.episodeInt,
      translationId: request.translationId,
      translationType: request.translationType,
      author: request.author,
      animeName: request.animeName,
      label: pick.label,
      sizeEstimate: pick.option.sizeBytes,
      state: 'waiting'
    }))
    const rec: JobRecord = {
      version: 1,
      jobId: (deps.newId ?? randomUUID)(),
      libraryId,
      libraryName: t.libraryName,
      root: t.root,
      createdAt: now(),
      status: 'running',
      items,
      titles: ids.map((id) => ({ animeId: id, name: manifestTitle(animeRecord(id), id) })),
      doneFiles: {},
      done: [],
      failed: {},
      skipped: Object.fromEntries(
        notThere
          .filter((r) => skippedKeys.has(r.key))
          .map((r) => [r.key, { animeId: r.animeId, label: r.label, reason: TOO_LARGE_REASON }])
      ),
      fsType: pf.fsType,
      unmerged: choice.merge ? 'merge' : 'copy-as-is',
      ...(choice.merge ? { codec: choice.codec } : {}),
      current: null,
      missing,
      ...(prefetch.length > 0 ? { prefetch } : {}),
      snapshotted: [],
      note:
        t.ownerNickname === undefined
          ? null
          : t.kind === 'foreign'
            ? `This drive has ${t.ownerNickname}'s library; this export went into a new library next to it.`
            : t.kind === 'claimed'
              ? `You use ${t.ownerNickname}'s library on this drive through a claim; this export went into a new library next to it.`
              : t.kind === 'other-owner'
                ? `Your library owned by ${t.ownerNickname} is on this drive; this export went into a new library next to it.`
                : `This drive has ${t.ownerNickname}'s library; this export added to '${t.libraryName}' next to it.`,
      error: null,
      ...(t.mode === 'metadata' ? { mode: 'metadata' as const, phase: 'copy' as const } : {})
    }
    await persist(rec)
    const job = makeJob(rec)
    runJob(job)
    emit(job)
    return { ok: true, job: view(job) }
  }

  async function init(): Promise<void> {
    let names: string[]
    try {
      names = await fsp.readdir(jobsDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const rec = JSON.parse(await fsp.readFile(path.join(jobsDir, name), 'utf8')) as JobRecord
        if (rec.version !== 1 || typeof rec.jobId !== 'string' || jobs.has(rec.jobId)) continue
        if (!TERMINAL.has(rec.status)) {
          rec.status = 'paused'
          await persist(rec)
        }
        const job = makeJob(rec)
        emit(job)
        // Where each pre-fetched item is, by the same evaluation a run makes (#577).
        if (!TERMINAL.has(rec.status)) {
          void job
            .refreshPrefetch()
            .catch((err) => console.warn('[export] pre-fetch check failed:', err))
        }
      } catch (err) {
        console.warn(`[export] skipped an unreadable job file ${name}:`, err)
      }
    }
  }

  async function pause(jobId: string): Promise<ExportJobView | null> {
    const job = jobs.get(jobId)
    if (!job) return null
    await job.pause()
    return view(job)
  }

  async function resume(jobId: string): Promise<ExportJobView | null> {
    const job = jobs.get(jobId)
    if (!job || TERMINAL.has(job.rec.status)) return job ? view(job) : null
    if (busyJob(jobId)) return view(job)
    if (job.rec.status === 'waiting-drive') void job.retryNow()
    else runJob(job)
    return view(job)
  }

  async function cancel(jobId: string): Promise<ExportJobView | null> {
    const job = jobs.get(jobId)
    if (!job) return null
    if (TERMINAL.has(job.rec.status)) {
      jobs.delete(jobId)
      await writes.get(jobId)
      await fsp.rm(path.join(jobsDir, `${jobId}.json`), { force: true })
      return null
    }
    await job.cancel()
    return view(job)
  }

  async function locate(
    jobId: string,
    dir: string
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const job = jobs.get(jobId)
    if (!job) return { ok: false, reason: 'No such export.' }
    const roots = await rootsWithId(dir, job.rec.libraryId)
    if (roots.length === 0) {
      return { ok: false, reason: `This folder doesn't hold the library '${job.rec.libraryName}'.` }
    }
    if (busyJob(jobId)) return { ok: false, reason: 'Another export is running.' }
    await job.relocate(roots[0])
    runJob(job)
    return { ok: true }
  }

  return {
    init,
    plan,
    start,
    pause,
    resume,
    cancel,
    list: () => [...jobs.values()].map((j) => view(j)).sort((a, b) => b.createdAt - a.createdAt),
    locate,
    settled: async (jobId) => {
      const job = jobs.get(jobId)
      if (!job) return
      while (job.running()) await job.running()
      await writes.get(jobId)
    }
  }
}
