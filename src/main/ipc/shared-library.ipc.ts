// Shared Library IPC: opening a library (#578), export jobs (#574) and copies
// onto this PC (#579). The work lives in `services/attached-library`,
// `services/shared-library-export` and `services/shared-library-import`; this
// router adds the folder pickers. `SHARED_LIBRARIES_CHANGED` is broadcast
// by the attached-library service's `onChanged` hook, and `SHARED_LIBRARY_FOUND`
// by the availability poller (#581), both wired in `src/main/index.ts`.

import { BrowserWindow, ipcMain } from 'electron'
import { CHANNELS } from '@shared/ipc/channels'
import { pickFolder } from '../lib/pick-folder'
import { sameRoot } from '../lib/shared-library/mount-candidates'
import type { AppDeps } from './index'

export function register({
  store,
  attachedLibraryService,
  sharedLibraryExport,
  sharedLibraryImport,
  syncRunner
}: AppDeps): void {
  async function pickFor(sender: Electron.WebContents, title: string): Promise<string | null> {
    // The sender's window, not the focused one: an unfocused window can still ask.
    const win = BrowserWindow.fromWebContents(sender)
    if (!win) return null
    return pickFolder(store, win, { title, properties: ['openDirectory', 'createDirectory'] })
  }

  // --- Open a Shared Library (#578)
  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_PICK_AND_DISCOVER,
    async (event): Promise<SharedLibraryDiscovery> => {
      const win = BrowserWindow.fromWebContents(event.sender)
      const dir = await pickFolder(store, win, { title: 'Open Shared Library' })
      if (dir === null) return { dir: null, candidates: [] }
      return { dir, candidates: await attachedLibraryService.discover(dir) }
    }
  )

  /** The merge after a root change, in the background: the caller never waits for it. */
  const kickRun = (libraryId: string): void => {
    if (!syncRunner) return
    void syncRunner
      .runLibrary(libraryId, 'attach')
      .catch((err) => console.error('[sync] the attach run failed:', err))
  }

  /** `move`'s result, with the background run when the root actually changed (#789). */
  async function moved(
    libraryId: string,
    move: () => Promise<SharedLibraryRelocateResult>
  ): Promise<SharedLibraryRelocateResult> {
    const before = attachedLibraryService.get(libraryId)?.root
    const r = await move()
    if (r.ok && (before === undefined || !sameRoot(before, r.library.root))) kickRun(libraryId)
    return r
  }

  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_ATTACH,
    async (
      _event,
      libraryId: string,
      choice?: SharedLibraryAttachChoice,
      from?: unknown,
      opts?: SharedLibraryAttachOptions
    ) => {
      if (typeof libraryId !== 'string') return { ok: false, error: 'No library given.' }
      const c = choice === 'claim' || choice === 'videos' ? choice : undefined
      const r = await attachedLibraryService.attach(
        libraryId,
        c,
        from === 'found' ? 'found' : 'opened',
        { confirmOlder: opts?.confirmOlder === true }
      )
      // The merge after attach (#584), in the background: the attach never waits for it.
      if (r.ok) kickRun(libraryId)
      return r
    }
  )

  // --- The merge (#584): Sync now (every library, or one title's) and the status line
  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_SYNC_NOW,
    async (_event, req?: SyncNowRequest): Promise<SyncRunResult | null> => {
      if (!syncRunner) return null
      const animeId = Number.isSafeInteger(req?.animeId) ? req!.animeId! : null
      if (animeId !== null) return syncRunner.runTitle(animeId, 'manual')
      if (typeof req?.libraryId === 'string') return syncRunner.runLibrary(req.libraryId, 'manual')
      return syncRunner.runAll('manual')
    }
  )

  ipcMain.handle(
    CHANNELS.SYNC_GET_STATUS,
    (): Promise<SyncStatus> =>
      syncRunner?.status() ?? Promise.resolve({ running: [], libraries: {} })
  )

  // --- The review sheet and the read-only history (#585)
  ipcMain.handle(
    CHANNELS.SYNC_LIST_CONFLICTS,
    (): Promise<SyncConflictItem[]> => syncRunner?.listConflicts() ?? Promise.resolve([])
  )

  ipcMain.handle(
    CHANNELS.SYNC_RESOLVE,
    (
      _event,
      conflictIds: unknown,
      choices: unknown
    ): Promise<SyncResolveResult> | SyncResolveResult => {
      const ids = Array.isArray(conflictIds)
        ? conflictIds.filter((id): id is string => typeof id === 'string')
        : []
      const map =
        choices && typeof choices === 'object'
          ? (choices as Record<string, SyncConflictChoice>)
          : {}
      if (!syncRunner) return { resolved: [], failed: [], notes: [] }
      return syncRunner.resolve(ids, map)
    }
  )

  ipcMain.handle(
    CHANNELS.SYNC_LIST_HISTORY,
    (_event, req?: SyncHistoryRequest): Promise<SyncHistoryPage> =>
      syncRunner?.listHistory(req && typeof req === 'object' ? req : {}) ??
      Promise.resolve({ entries: [], nextBefore: null })
  )

  // An unplugged library lists from the snapshot cache; a claim PC's rates come
  // from the library base (#582).
  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_LIST,
    (): Promise<AttachedLibraryInfo[]> => attachedLibraryService.listWithRates()
  )

  ipcMain.handle(CHANNELS.SHARED_LIBRARY_GET_TITLE, (_event, libraryId: string, animeId: number) =>
    typeof libraryId === 'string' && Number.isSafeInteger(animeId)
      ? attachedLibraryService.getTitle(libraryId, animeId)
      : null
  )

  // --- Forget, Re-locate, "Don't ask for this drive" (#581)
  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_FORGET,
    (_event, libraryId: string, opts?: { confirmDropPending?: boolean }) =>
      typeof libraryId === 'string'
        ? attachedLibraryService.forget(libraryId, {
            confirmDropPending: opts?.confirmDropPending === true
          })
        : { needsConfirm: false }
  )

  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_RELOCATE,
    async (event, libraryId: string): Promise<SharedLibraryRelocateResult> => {
      if (typeof libraryId !== 'string') return { ok: false, error: 'No library given.' }
      const dir = await pickFor(event.sender, 'Re-locate the Shared Library')
      if (!dir) return { ok: false, error: null }
      return moved(libraryId, () => attachedLibraryService.relocate(libraryId, dir))
    }
  )

  // Back to the newest copy this PC has read (#789); the renderer never passes a path.
  ipcMain.handle(
    CHANNELS.SHARED_LIBRARY_SWITCH_TO_NEWEST,
    (_event, libraryId: unknown): Promise<SharedLibraryRelocateResult> => {
      if (typeof libraryId !== 'string') {
        return Promise.resolve({ ok: false, error: 'No library given.' })
      }
      return moved(libraryId, () => attachedLibraryService.switchToNewest(libraryId))
    }
  )

  ipcMain.handle(CHANNELS.SHARED_LIBRARY_DISMISS_PROMPT, (_event, libraryIds: unknown) => {
    if (Array.isArray(libraryIds)) {
      attachedLibraryService.dismissPrompt(libraryIds.filter((id) => typeof id === 'string'))
    }
  })

  // --- Export to a Shared Library (#574)
  const svc = sharedLibraryExport
  ipcMain.handle(CHANNELS.EXPORT_PLAN, (_e, req: ExportPlanRequest) => svc.plan(req))
  ipcMain.handle(CHANNELS.EXPORT_START, (_e, req: ExportStartRequest) => svc.start(req))
  ipcMain.handle(CHANNELS.EXPORT_PAUSE, (_e, jobId: string) => svc.pause(jobId))
  ipcMain.handle(CHANNELS.EXPORT_RESUME, (_e, jobId: string) => svc.resume(jobId))
  ipcMain.handle(CHANNELS.EXPORT_CANCEL, (_e, jobId: string) => svc.cancel(jobId))
  ipcMain.handle(CHANNELS.EXPORT_LIST_JOBS, () => svc.list())
  ipcMain.handle(CHANNELS.EXPORT_PICK_TARGET, (e) =>
    pickFor(e.sender, 'Choose a folder for the Shared Library')
  )
  ipcMain.handle(
    CHANNELS.EXPORT_LOCATE_TARGET,
    async (e, jobId: string): Promise<{ ok: boolean; reason: string | null }> => {
      const dir = await pickFor(e.sender, 'Locate the Shared Library')
      if (!dir) return { ok: false, reason: null }
      const r = await svc.locate(jobId, dir)
      return r.ok ? { ok: true, reason: null } : { ok: false, reason: r.reason }
    }
  )

  // --- Copy to this PC and Import all (#579)
  const imp = sharedLibraryImport
  ipcMain.handle(CHANNELS.IMPORT_PLAN, (_e, req: ImportPlanRequest) => imp.plan(req))
  ipcMain.handle(CHANNELS.IMPORT_START, (_e, req: ImportStartRequest) => imp.start(req))
  ipcMain.handle(
    CHANNELS.IMPORT_RESOLVE_DUPLICATE,
    (_e, jobId: string, answer: ImportDuplicateAnswer) => imp.resolveDuplicate(jobId, answer)
  )
  ipcMain.handle(CHANNELS.IMPORT_PAUSE, (_e, jobId: string) => imp.pause(jobId))
  ipcMain.handle(CHANNELS.IMPORT_RESUME, (_e, jobId: string) => imp.resume(jobId))
  ipcMain.handle(CHANNELS.IMPORT_CANCEL, (_e, jobId: string) => imp.cancel(jobId))
  ipcMain.handle(CHANNELS.IMPORT_LIST_JOBS, () => imp.list())
}
