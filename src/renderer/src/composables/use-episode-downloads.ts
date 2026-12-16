// File-on-disk helpers, download orchestration, watch progress, and
// continue-watching for AnimeDetailView. Phase 5 slice 5b.2 (#118).
//
// Owns only the transient flags `downloading` + `errorMessage`. The data refs
// (episodeMeta, fileStatus, downloadGroups, watchProgress) live at the
// component level so both this composable and useEpisodeList can read them
// without a circular construction. The composable's job is the actions +
// helpers + computeds derived from those refs.
//
// Lifecycle hooks are NOT registered here — the component wires its own
// onMounted/onUnmounted around `subscribeFileEpisodesChanged()`. Keeps the
// composable callable from Vitest without a Vue component context.

import { ref, computed, nextTick, type Ref, type ComputedRef } from 'vue'
import { sanitizeFilename, toPlayerTranslations } from '../utils'
import type { EpisodeRow } from './use-episode-list'
import type { useDownloadsStore } from '../stores/downloads'
import type { usePlayerStore } from '../stores/player'

type TranslationListEntry = { id: number; label: string; type: string; height: number }

/**
 * The primary tracker's progress for Continue, from `useTrackerRate` (#704).
 * `checked`: the accounts are known. `hasAccount`: any tracker has a user.
 * `loading`: the primary's rate hasn't settled on this mount. `status`: the
 * loaded rate's status. `episodes`: the form's episode count.
 */
export interface ResumeProgress {
  checked: boolean
  hasAccount: boolean
  loading: boolean
  status: ShikiUserRateStatus | null
  episodes: number
}

type AllEpisodesEntry = {
  // Mirrors `PlayerEpisode.id` (#419) — the player fetches by upstream episode
  // id, and every entry past the current page arrives with no translations.
  id: number
  episodeInt: string
  episodeFull: string
  translations: TranslationListEntry[]
  downloadedTrIds: number[]
}

export function useEpisodeDownloads(deps: {
  anime: Ref<AnimeDetail | null>
  getAnimeId: () => number
  getAnimeName: () => string
  // Component-owned data refs (write access)
  episodeMeta: Ref<Record<string, EpisodeMeta[]>>
  fileStatus: Ref<Record<string, EpisodeFileEntry[]>>
  downloadGroups: Ref<Map<string, EpisodeGroup>>
  watchProgress: Ref<Record<string, WatchProgressEntry>>
  // From useEpisodeList
  filteredEpisodes: ComputedRef<EpisodeSummary[]>
  episodes: Ref<Map<number, EpisodeDetail>>
  episodeRows: ComputedRef<EpisodeRow[]>
  getRealHeight: (tr: Translation) => number
  currentPage: Ref<number>
  isPaginated: ComputedRef<boolean>
  goToPage: (page: number) => Promise<void>
  loadingEpisodes: Ref<boolean>
  // From useTrackerRate
  resumeProgress: ComputedRef<ResumeProgress>
  // Stores + settings
  downloadsStore: ReturnType<typeof useDownloadsStore>
  playerStore: ReturnType<typeof usePlayerStore>
  playerMode: Ref<'system' | 'builtin'>
  pageSize: number
  // The offline store's `isOffline` (#568); absent reads as online.
  isOffline?: Ref<boolean>
}): {
  downloading: Ref<boolean>
  errorMessage: Ref<string>
  systemOpenFailed: ComputedRef<boolean>
  downloadBlockedReason: ComputedRef<string | null>
  continueTarget: ComputedRef<EpisodeSummary | null>
  continueReady: ComputedRef<boolean>
  continueLabel: ComputedRef<string>
  hasActiveDownloads: ComputedRef<boolean>
  episodeProgressPercent: (episodeInt: string) => number
  isEpisodeWatched: (episodeInt: string) => boolean
  isEpisodeWatchedLocally: (episodeInt: string) => boolean
  toggleEpisodeWatched: (episodeInt: string) => Promise<void>
  getFileForTranslation: (
    episodeInt: string,
    translationId: number | undefined
  ) => EpisodeFileEntry | null
  hasAnyFile: (episodeInt: string) => boolean
  selectedTrHasFile: (row: EpisodeRow) => boolean
  buildTranslationList: (row: EpisodeRow | undefined) => TranslationListEntry[]
  buildAllEpisodes: () => AllEpisodesEntry[]
  dlProgress: (item: DownloadProgressItem | null) => number
  getGroup: (episodeFull: string) => EpisodeGroup | undefined
  downloadGroupChanged: (a: EpisodeGroup | undefined, b: EpisodeGroup | undefined) => boolean
  loadWatchProgress: () => Promise<void>
  checkFileStatus: () => Promise<void>
  updateDownloadGroups: (groups: EpisodeGroup[]) => void
  downloadAll: () => Promise<void>
  downloadEpisode: (row: EpisodeRow) => Promise<void>
  cancelEpisodeDownload: (episodeLabel: string) => Promise<void>
  cancelAllDownloads: () => Promise<void>
  openFile: (row: EpisodeRow, opts?: { builtin?: boolean }) => Promise<void>
  openFailedInBuiltin: () => Promise<void>
  playStream: (row: EpisodeRow) => Promise<void>
  canPlayPartial: (row: EpisodeRow) => boolean
  playPartial: (row: EpisodeRow) => Promise<void>
  showInFolder: (row: EpisodeRow) => void
  deleteFile: (row: EpisodeRow) => Promise<void>
  continueWatching: () => Promise<void>
  subscribeFileEpisodesChanged: () => Unsubscribe
} {
  const downloading = ref(false)
  const errorMessage = ref('')
  // The system player didn't take the file (#788): `errorMessage` is its mapped
  // text while this matches, so another message replacing it drops the notice.
  const systemOpenFailedText = ref('')
  let systemOpenFailedRow: EpisodeRow | null = null
  const systemOpenFailed = computed(
    () => !!errorMessage.value && errorMessage.value === systemOpenFailedText.value
  )
  // Offline nothing new is enqueued; pause, cancel and merge stay available.
  const downloadBlockedReason = computed(() =>
    deps.isOffline?.value ? 'Downloads need an internet connection' : null
  )

  async function loadWatchProgress(): Promise<void> {
    try {
      deps.watchProgress.value = await window.api.watchProgressGetAll(deps.getAnimeId())
    } catch (err) {
      console.error('Failed to load watch progress:', err)
    }
  }

  function episodeProgressPercent(episodeInt: string): number {
    const entry = deps.watchProgress.value[episodeInt]
    if (!entry || !entry.duration) return 0
    const pct = Math.min(100, Math.round((entry.position / entry.duration) * 100))
    return pct < 2 ? 0 : pct
  }

  function isEpisodeWatched(episodeInt: string): boolean {
    if (deps.resumeProgress.value.status === 'completed') return true
    return !!deps.watchProgress.value[episodeInt]?.watched
  }

  // The local `watched` flag alone. `isEpisodeWatched` also answers true for a
  // completed tracker rate, which the mark-(un)watched toggle never changes.
  function isEpisodeWatchedLocally(episodeInt: string): boolean {
    return !!deps.watchProgress.value[episodeInt]?.watched
  }

  async function toggleEpisodeWatched(episodeInt: string): Promise<void> {
    try {
      await window.api.watchProgressSetWatched(
        deps.getAnimeId(),
        episodeInt,
        !isEpisodeWatchedLocally(episodeInt)
      )
    } catch (err) {
      console.error('Failed to set the watched flag:', err)
      return
    }
    window.dispatchEvent(new CustomEvent('watch-progress-updated'))
    await loadWatchProgress()
  }

  const continueTarget = computed<EpisodeSummary | null>(() => {
    const eps = deps.filteredEpisodes.value
    if (eps.length === 0) return null

    const progress = deps.resumeProgress.value

    // Completed → "Continue" means "start rewatching from ep 1". Without this
    // the episodes >= eps.length branch below would land on the last episode.
    if (progress.status === 'completed') {
      return eps[0]
    }

    // 1) If the primary tracker reports N completed episodes, jump to episode
    // N+1. The tracker is authoritative — ignore local saved positions for
    // earlier episodes.
    if (progress.hasAccount && progress.episodes > 0 && progress.episodes < eps.length) {
      return eps[progress.episodes]
    }

    // 2) Prefer an episode with an unfinished saved position (most recent).
    let bestResume: EpisodeSummary | null = null
    let bestUpdatedAt = 0
    for (const ep of eps) {
      const entry = deps.watchProgress.value[ep.episodeInt]
      if (!entry || entry.watched) continue
      if (!entry.position || !entry.duration) continue
      if (entry.updatedAt > bestUpdatedAt) {
        bestUpdatedAt = entry.updatedAt
        bestResume = ep
      }
    }
    if (bestResume) return bestResume

    // 3) First episode after the last locally-watched one.
    let lastWatchedIdx = -1
    for (let i = 0; i < eps.length; i++) {
      if (isEpisodeWatched(eps[i].episodeInt)) lastWatchedIdx = i
    }
    const nextIdx = lastWatchedIdx + 1
    if (nextIdx < eps.length) return eps[nextIdx]

    // 4) Everything watched — fall back to the last episode.
    return eps[eps.length - 1]
  })

  const continueReady = computed<boolean>(() => {
    if (!deps.anime.value || deps.filteredEpisodes.value.length === 0) return false
    if (deps.loadingEpisodes.value) return false
    const progress = deps.resumeProgress.value
    if (deps.anime.value.myAnimeListId && !progress.checked) return false
    if (progress.hasAccount && progress.loading) return false
    return continueTarget.value !== null
  })

  const continueLabel = computed<string>(() => {
    const target = continueTarget.value
    if (!target) return 'Continue'
    const entry = deps.watchProgress.value[target.episodeInt]
    const verb = entry && entry.position > 0 && !entry.watched ? 'Resume' : 'Continue'
    return `${verb} · Ep ${target.episodeInt}`
  })

  async function checkFileStatus(): Promise<void> {
    if (!deps.anime.value || deps.filteredEpisodes.value.length === 0) return
    const name = deps.getAnimeName()
    const episodeInts = deps.filteredEpisodes.value.map((ep) => ep.episodeInt)
    deps.fileStatus.value = await window.api.fileCheckEpisodes(name, episodeInts)
    deps.episodeMeta.value = await window.api.downloadedEpisodesGet(deps.getAnimeId())
  }

  function buildTranslationList(row: EpisodeRow | undefined): TranslationListEntry[] {
    if (!row) return []
    return row.allTranslations.map((tr) => ({
      id: tr.id,
      label: tr.authorsSummary,
      type: tr.type,
      height: deps.getRealHeight(tr)
    }))
  }

  // The full filtered episode list, with translations for whatever the detail
  // view happens to have loaded.
  //
  // The two-source mismatch is deliberate and documented rather than fixed here
  // (#419): `deps.episodes` is filled only from `pagedEpisodes`, so it holds one
  // PAGE_SIZE window, while `downloadedTrIds` comes from the anime-wide
  // `episodeMeta`. Off-page entries therefore ship `translations: []` with
  // `downloadedTrIds` populated. Pre-fetching every page here is the wrong
  // answer for a 1000-episode show; the player fills the gap on demand from
  // `id`, which is why that field exists.
  function buildAllEpisodes(): AllEpisodesEntry[] {
    return deps.filteredEpisodes.value.map((ep) => {
      const detail = deps.episodes.value.get(ep.id)
      // The measured height, not the declared one — this is the one producer
      // with a probe cache to substitute. See `toPlayerTranslations`.
      const translations = toPlayerTranslations(detail, deps.getRealHeight)
      const metas = deps.episodeMeta.value[ep.episodeInt] || []
      const downloadedTrIds = metas.map((m) => m.translationId)
      return {
        id: ep.id,
        episodeInt: ep.episodeInt,
        episodeFull: ep.episodeFull,
        translations,
        downloadedTrIds
      }
    })
  }

  function getFileForTranslation(
    episodeInt: string,
    translationId: number | undefined
  ): EpisodeFileEntry | null {
    const files = deps.fileStatus.value[episodeInt]
    if (!files || files.length === 0) return null
    // Find file matching the translation's author via metadata
    if (translationId) {
      const metas = deps.episodeMeta.value[episodeInt] || []
      const meta = metas.find((m) => m.translationId === translationId)
      if (meta) {
        // Match by author tag
        const authorTag = sanitizeFilename(meta.author)
        const match = files.find((f) => f.author === authorTag)
        if (match) return match
        // Legacy file (no author tag) — only match if it's the sole metadata
        // entry
        if (metas.length === 1 && files.length === 1 && !files[0].author) {
          return files[0]
        }
      }
    }
    // No specific match found
    return null
  }

  function hasAnyFile(episodeInt: string): boolean {
    const files = deps.fileStatus.value[episodeInt]
    return !!files && files.length > 0
  }

  function selectedTrHasFile(row: EpisodeRow): boolean {
    if (!row.selectedTr) return false
    return !!getFileForTranslation(row.episode.episodeInt, row.selectedTr.id)
  }

  function downloadGroupChanged(a: EpisodeGroup | undefined, b: EpisodeGroup | undefined): boolean {
    if (!a && !b) return false
    if (!a || !b) return true
    if (a.mergeStatus !== b.mergeStatus || a.mergePercent !== b.mergePercent) return true
    const av = a.video,
      bv = b.video
    if (!av && !bv) return false
    if (!av || !bv) return true
    return (
      av.status !== bv.status ||
      av.bytesReceived !== bv.bytesReceived ||
      av.totalBytes !== bv.totalBytes ||
      av.speed !== bv.speed
    )
  }

  function updateDownloadGroups(groups: EpisodeGroup[]): void {
    const prev = deps.downloadGroups.value
    const map = new Map<string, EpisodeGroup>()
    let newlyCompleted = false
    let changed = false
    const animeName = deps.getAnimeName()
    for (const g of groups) {
      if (g.animeName === animeName) {
        map.set(g.episodeLabel, g)
        const old = prev.get(g.episodeLabel)
        if (downloadGroupChanged(old, g)) changed = true
        if (g.mergeStatus === 'completed' && old?.mergeStatus !== 'completed') {
          newlyCompleted = true
        }
        if (g.video?.status === 'completed' && old?.video?.status !== 'completed') {
          newlyCompleted = true
        }
      }
    }
    // Also detect removals (prev had entries that new map doesn't)
    if (prev.size !== map.size) changed = true
    if (!changed) return
    deps.downloadGroups.value = map
    if (newlyCompleted) {
      void checkFileStatus()
    }
  }

  function dlProgress(item: DownloadProgressItem | null): number {
    if (!item || item.totalBytes <= 0) return 0
    return (item.bytesReceived / item.totalBytes) * 100
  }

  function getGroup(episodeFull: string): EpisodeGroup | undefined {
    return deps.downloadGroups.value.get(episodeFull)
  }

  const hasActiveDownloads = computed(() => deps.downloadGroups.value.size > 0)

  async function checkToken(): Promise<boolean> {
    const token = (await window.api.getSetting('token')) as string
    if (!token) {
      errorMessage.value = 'API token is required for downloads. Set it in Settings.'
      setTimeout(() => {
        errorMessage.value = ''
      }, 5000)
      return false
    }
    return true
  }

  async function downloadAll(): Promise<void> {
    if (!deps.anime.value || downloadBlockedReason.value) return
    if (!(await checkToken())) return

    const name = deps.getAnimeName()
    const requests: DownloadRequest[] = []

    for (const row of deps.episodeRows.value) {
      if (row.selectedTr && !row.isLocked && !selectedTrHasFile(row)) {
        requests.push({
          translationId: row.selectedTr.id,
          height: deps.getRealHeight(row.selectedTr),
          animeName: name,
          episodeLabel: row.episode.episodeFull,
          episodeInt: row.episode.episodeInt,
          animeId: deps.anime.value!.id,
          translationType: row.selectedTr.type,
          author: row.selectedTr.authorsSummary
        })
      }
    }

    if (requests.length === 0) return
    downloading.value = true
    try {
      await window.api.downloadedAnimeAdd(JSON.parse(JSON.stringify(deps.anime.value)))
      await window.api.downloadEnqueue(requests)
    } finally {
      downloading.value = false
    }
  }

  async function downloadEpisode(row: EpisodeRow): Promise<void> {
    if (!row.selectedTr || !deps.anime.value || downloadBlockedReason.value) return
    if (!(await checkToken())) return

    await window.api.downloadedAnimeAdd(JSON.parse(JSON.stringify(deps.anime.value)))
    await window.api.downloadEnqueue([
      {
        translationId: row.selectedTr.id,
        height: deps.getRealHeight(row.selectedTr),
        animeName: deps.getAnimeName(),
        episodeLabel: row.episode.episodeFull,
        episodeInt: row.episode.episodeInt,
        animeId: deps.anime.value!.id,
        translationType: row.selectedTr.type,
        author: row.selectedTr.authorsSummary
      }
    ])
  }

  async function cancelEpisodeDownload(episodeLabel: string): Promise<void> {
    await window.api.downloadCancelByEpisode(deps.getAnimeName(), episodeLabel)
  }

  async function cancelAllDownloads(): Promise<void> {
    await window.api.downloadCancelByEpisode(deps.getAnimeName())
  }

  /** `builtin` plays in the built-in player this once, whatever `playerMode` says (#788). */
  async function openFile(row: EpisodeRow, opts: { builtin?: boolean } = {}): Promise<void> {
    if (!row.selectedTr) return
    const info = getFileForTranslation(row.episode.episodeInt, row.selectedTr.id)
    if (!info) return
    // The notice stays until the next Play.
    if (systemOpenFailed.value) errorMessage.value = ''
    systemOpenFailedText.value = ''
    systemOpenFailedRow = null

    if (opts.builtin || deps.playerMode.value === 'builtin') {
      const name = deps.anime.value ? deps.getAnimeName() : ''
      const localSubs = await window.api.playerGetLocalSubtitles(info.filePath)
      const allEps = buildAllEpisodes()
      const epIdx = allEps.findIndex((e) => e.episodeInt === row.episode.episodeInt)
      deps.playerStore.openPlayer({
        filePath: info.filePath,
        streamUrl: '',
        subtitleContent: localSubs || '',
        animeName: name,
        episodeLabel: row.episode.episodeInt,
        availableStreams: [],
        translationId: row.selectedTr.id,
        translations: buildTranslationList(row),
        downloadedTrIds: [...row.downloadedTrIds],
        allEpisodes: allEps,
        episodeIndex: epIdx,
        animeId: deps.getAnimeId(),
        malId: deps.anime.value?.myAnimeListId ?? 0
      })
    } else {
      const result = await window.api.fileOpenInSystemPlayer(info.filePath)
      if (result.ok) return
      errorMessage.value = result.message
      if (result.kind === 'not-found') {
        await checkFileStatus()
      } else {
        systemOpenFailedText.value = result.message
        systemOpenFailedRow = row
      }
    }
  }

  /** The notice's "Play in built-in player": the episode it is about. */
  async function openFailedInBuiltin(): Promise<void> {
    const row = systemOpenFailedRow
    if (row) await openFile(row, { builtin: true })
  }

  async function playStream(row: EpisodeRow): Promise<void> {
    if (!row.selectedTr) return
    const name = deps.anime.value ? deps.getAnimeName() : ''
    const result = await window.api.playerGetStreamUrl(
      row.selectedTr.id,
      deps.getRealHeight(row.selectedTr)
    )
    if (result) {
      const allEps = buildAllEpisodes()
      const epIdx = allEps.findIndex((e) => e.episodeInt === row.episode.episodeInt)
      deps.playerStore.openPlayer({
        filePath: '',
        streamUrl: result.streamUrl,
        subtitleContent: result.subtitleContent || '',
        animeName: name,
        episodeLabel: row.episode.episodeInt,
        availableStreams: result.availableStreams,
        translationId: row.selectedTr.id,
        translations: buildTranslationList(row),
        downloadedTrIds: [...row.downloadedTrIds],
        allEpisodes: allEps,
        episodeIndex: epIdx,
        animeId: deps.getAnimeId(),
        malId: deps.anime.value?.myAnimeListId ?? 0
      })
    } else {
      // #354: playerGetStreamUrl collapses "no stream for this translation"
      // and "the API refused the request" to the same null — without this,
      // the Play button did nothing at all, with no toast or banner.
      errorMessage.value =
        'Could not start playback. The stream may be unavailable, or your API token may have expired — check Settings → Connectors.'
      setTimeout(() => {
        errorMessage.value = ''
      }, 5000)
    }
  }

  // Watch-while-downloading (#63): the episode's video is on its way to disk —
  // offer local playback of the growing .part instead of a CDN stream.
  function canPlayPartial(row: EpisodeRow): boolean {
    if (deps.playerMode.value !== 'builtin') return false
    const status = getGroup(row.episode.episodeFull)?.video?.status
    return status === 'downloading' || status === 'paused'
  }

  async function playPartial(row: EpisodeRow): Promise<void> {
    const group = getGroup(row.episode.episodeFull)
    const trId = group?.video?.translationId
    if (!trId) return
    const name = deps.anime.value ? deps.getAnimeName() : ''
    const local = await window.api.playerFindLocalFile(
      name,
      row.episode.episodeInt,
      trId,
      row.episode.episodeFull
    )
    if (!local?.isPartial) {
      // .part not servable (no bytes yet / moov-at-end / size unknown) —
      // fall back to CDN streaming.
      await playStream(row)
      return
    }
    const allEps = buildAllEpisodes()
    const epIdx = allEps.findIndex((e) => e.episodeInt === row.episode.episodeInt)
    deps.playerStore.openPlayer({
      filePath: local.filePath,
      streamUrl: '',
      subtitleContent: local.subtitleContent || '',
      animeName: name,
      episodeLabel: row.episode.episodeInt,
      availableStreams: [],
      translationId: trId,
      translations: buildTranslationList(row),
      downloadedTrIds: [...row.downloadedTrIds],
      allEpisodes: allEps,
      episodeIndex: epIdx,
      animeId: deps.getAnimeId(),
      malId: deps.anime.value?.myAnimeListId ?? 0
    })
  }

  function showInFolder(row: EpisodeRow): void {
    if (!row.selectedTr) return
    const info = getFileForTranslation(row.episode.episodeInt, row.selectedTr.id)
    if (!info) return
    void window.api.fileShowInFolder(info.filePath)
  }

  async function deleteFile(row: EpisodeRow): Promise<void> {
    if (!row.selectedTr) return
    const info = getFileForTranslation(row.episode.episodeInt, row.selectedTr.id)
    if (!info) return
    await window.api.fileDeleteEpisode(
      deps.getAnimeName(),
      row.episode.episodeInt,
      deps.getAnimeId(),
      row.selectedTr.id
    )
    await checkFileStatus()
  }

  async function continueWatching(): Promise<void> {
    const target = continueTarget.value
    if (!target) return

    const eps = deps.filteredEpisodes.value
    const targetIdx = eps.findIndex((e) => e.episodeInt === target.episodeInt)
    if (targetIdx < 0) return

    const targetPage = deps.isPaginated.value ? Math.floor(targetIdx / deps.pageSize) : 0
    if (targetPage !== deps.currentPage.value) {
      await deps.goToPage(targetPage)
    }
    await nextTick()

    const row = deps.episodeRows.value.find((r) => r.episode.episodeInt === target.episodeInt)
    if (!row || !row.selectedTr) return

    if (selectedTrHasFile(row)) {
      await openFile(row)
    } else {
      await playStream(row)
    }
  }

  function subscribeFileEpisodesChanged(): Unsubscribe {
    return window.api.onFileEpisodesChanged((animeName, data) => {
      if (deps.anime.value && animeName === deps.getAnimeName()) {
        const episodeInts = deps.filteredEpisodes.value.map((ep) => ep.episodeInt)
        const baseMap = new Map<string, string>()
        for (const epInt of episodeInts) {
          const padded = epInt.padStart(2, '0')
          const base = sanitizeFilename(`${animeName} - ${padded}`)
          baseMap.set(base, epInt)
        }
        const filtered: typeof deps.fileStatus.value = {}
        for (const [base, files] of Object.entries(data)) {
          const epInt = baseMap.get(base)
          if (epInt) filtered[epInt] = files
        }
        deps.fileStatus.value = filtered
      }
    })
  }

  return {
    downloading,
    errorMessage,
    systemOpenFailed,
    downloadBlockedReason,
    continueTarget,
    continueReady,
    continueLabel,
    hasActiveDownloads,
    episodeProgressPercent,
    isEpisodeWatched,
    isEpisodeWatchedLocally,
    toggleEpisodeWatched,
    getFileForTranslation,
    hasAnyFile,
    selectedTrHasFile,
    buildTranslationList,
    buildAllEpisodes,
    dlProgress,
    getGroup,
    downloadGroupChanged,
    loadWatchProgress,
    checkFileStatus,
    updateDownloadGroups,
    downloadAll,
    downloadEpisode,
    cancelEpisodeDownload,
    cancelAllDownloads,
    openFile,
    openFailedInBuiltin,
    playStream,
    canPlayPartial,
    playPartial,
    showInFolder,
    deleteFile,
    continueWatching,
    subscribeFileEpisodesChanged
  }
}
