// @vitest-environment happy-dom
//
// Library → Shared Libraries management (#581): each section header's
// availability dot, badge, Last seen and "Last sync: never", S10's history
// links and review button, the ⋯ menu's Forget with its N/M confirmation, the Settings → Storage
// table, and the found-on-a-drive toast's Open starting the identity flow.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import SharedLibrariesTab from '../../src/renderer/src/components/shared-library/SharedLibrariesTab.vue'
import SharedLibrariesTable from '../../src/renderer/src/components/shared-library/SharedLibrariesTable.vue'
import ForgetLibraryDialog from '../../src/renderer/src/components/shared-library/ForgetLibraryDialog.vue'
import OpenLibraryDialog from '../../src/renderer/src/components/shared-library/OpenLibraryDialog.vue'
import {
  forgetConfirmText,
  foundText,
  newerReplicaText,
  syncStatusText,
  useSharedLibrariesStore
} from '../../src/renderer/src/stores/shared-libraries'

function lib(libraryId: string, over: Partial<AttachedLibraryInfo> = {}): AttachedLibraryInfo {
  return {
    libraryId,
    root: `/media/u/${libraryId}`,
    name: `Library ${libraryId}`,
    mode: 'metadata',
    ownerNickname: 'owner',
    ownerProvider: 'shikimori',
    layoutVersion: 1,
    role: 'owner',
    access: 'read-write',
    available: true,
    lastSeenAt: Date.now() - 3 * 3_600_000,
    lastSyncAt: null,
    pathOverflow: 0,
    mkvCount: 0,
    titles: [],
    ...over
  }
}

let list: AttachedLibraryInfo[]
let foundCb: ((f: SharedLibraryFound) => void) | null

function stubApi(overrides: Record<string, unknown> = {}): void {
  ;(window as unknown as { api: unknown }).api = new Proxy(
    {
      sharedLibraryList: vi.fn().mockImplementation(async () => list),
      ffmpegCheck: vi.fn().mockResolvedValue({ available: true }),
      onSharedLibraryFound: (cb: (f: SharedLibraryFound) => void) => {
        foundCb = cb
        return () => {}
      },
      // The identity warning reads the connected trackers (#714): none here.
      trackerListAccounts: async (): Promise<TrackerAccountsState> => ({
        accounts: [],
        primary: null,
        mirror: {},
        featureSources: {},
        newTrackerCardsEnabled: false
      }),
      ...overrides
    },
    {
      get: (target, prop, recv) =>
        prop in target ? Reflect.get(target, prop, recv) : () => () => {}
    }
  )
}

beforeEach(() => {
  setActivePinia(createPinia())
  list = []
  foundCb = null
})

describe('the management row', () => {
  it('renders availability dots, badges, Last seen only while unavailable, and Last sync: never', async () => {
    list = [
      lib('a', { role: 'owner' }),
      lib('b', { role: 'claim', available: false }),
      lib('c', { role: 'videos', mode: 'videos', ownerNickname: null, access: 'read-only' }),
      lib('d', { role: 'foreign' })
    ]
    stubApi()
    const w = mount(SharedLibrariesTab, { props: { starredIds: new Set<number>() } })
    await flushPromises()
    const sections = w.findAll('[data-testid="shared-library-section"]')
    expect(sections).toHaveLength(4)
    const dots = w.findAll('[data-testid="availability-dot"]')
    expect(dots.map((d) => d.attributes('data-available'))).toEqual([
      'true',
      'false',
      'true',
      'true'
    ])
    expect(dots[1].classes()).toContain('off')
    expect(w.findAll('[data-testid="role-badge"]').map((b) => b.text())).toEqual([
      'Owner',
      'Claimed',
      'Videos only',
      'Videos only'
    ])
    expect(sections[2].find('[data-testid="read-only-badge"]').exists()).toBe(true)
    expect(sections[0].find('[data-testid="read-only-badge"]').exists()).toBe(false)
    const seen = w.findAll('[data-testid="last-seen"]')
    expect(seen).toHaveLength(1)
    expect(sections[1].find('[data-testid="last-seen"]').text()).toBe('Last seen 3 h ago')
    expect(w.findAll('[data-testid="last-sync"]').map((s) => s.text())).toEqual(
      Array(4).fill('Last sync: never')
    )
  })

  it('Sync history in the header (every library) and on each row (that library); "Needs your input" only while conflicts are held (#585)', async () => {
    list = [lib('a'), lib('b')]
    const page = { entries: [], nextBefore: null }
    const listHistory = vi.fn(async () => page)
    let held: unknown[] = []
    stubApi({ syncListHistory: listHistory, syncListConflicts: vi.fn(async () => held) })
    const w = mount(SharedLibrariesTab, { props: { starredIds: new Set<number>() } })
    await flushPromises()
    expect(w.find('[data-testid="review-conflicts"]').exists()).toBe(false)
    await w.find('[data-testid="sync-history-all"]').trigger('click')
    expect(listHistory).toHaveBeenLastCalledWith({})
    const rows = w.findAll('[data-testid="library-sync-history"]')
    expect(rows).toHaveLength(2)
    await rows[1].trigger('click')
    expect(listHistory).toHaveBeenLastCalledWith({ libraryId: 'b' })

    held = [{ id: 'c1' }, { id: 'c2' }]
    const { useSyncStore } = await import('../../src/renderer/src/stores/sync')
    await useSyncStore().loadConflicts()
    await flushPromises()
    expect(w.find('[data-testid="review-conflicts"]').text()).toBe('Needs your input2')
  })

  it('Sync now runs every library, shows Syncing… and stays disabled while the run is in flight (#584)', async () => {
    list = [lib('a')]
    let finish!: () => void
    const syncNow = vi.fn(() => new Promise<null>((res) => (finish = () => res(null))))
    stubApi({
      sharedLibrarySyncNow: syncNow,
      syncGetStatus: vi.fn(async () => ({ running: [], libraries: {} }))
    })
    const w = mount(SharedLibrariesTab, { props: { starredIds: new Set<number>() } })
    await flushPromises()
    const btn = w.find('[data-testid="sync-now"]')
    await btn.trigger('click')
    expect(btn.text()).toBe('Syncing…')
    expect(btn.attributes('disabled')).toBeDefined()
    await btn.trigger('click')
    expect(syncNow).toHaveBeenCalledTimes(1)
    expect(syncNow).toHaveBeenCalledWith({})
    finish()
    await flushPromises()
    expect(btn.text()).toBe('Sync now')
  })

  it('the status line reads "N changes synced, M need review" from the last run (#584)', async () => {
    list = [lib('a')]
    const last: SyncLibraryResult = {
      libraryId: 'a',
      drive: 'ok',
      shikimori: 'ok',
      counts: { applied: 3, conflicts: 1, clamped: 0 },
      waitingMalIds: [],
      rewatchesSuperseded: 0
    }
    stubApi({
      syncGetStatus: vi.fn(async () => ({ running: [], libraries: { a: { last, needReview: 1 } } }))
    })
    const w = mount(SharedLibrariesTab, { props: { starredIds: new Set<number>() } })
    await flushPromises()
    expect(w.find('[data-testid="sync-status"]').text()).toBe('3 changes synced, 1 need review')
  })

  it('the ⋯ menu holds Open folder, Re-locate… and Forget; Forget opens the confirmation', async () => {
    list = [lib('a')]
    const fileOpen = vi.fn().mockResolvedValue('')
    stubApi({ fileOpen })
    const w = mount(SharedLibrariesTab, {
      props: { starredIds: new Set<number>() },
      attachTo: document.body
    })
    await flushPromises()
    await w.find('[data-testid="library-menu"]').trigger('click')
    expect(w.findAll('[role="menuitem"]').map((b) => b.text())).toEqual([
      'Open folder',
      'Re-locate…',
      'Forget'
    ])
    await w.find('[data-testid="menu-open-folder"]').trigger('click')
    expect(fileOpen).toHaveBeenCalledWith('/media/u/a')
    await w.find('[data-testid="library-menu"]').trigger('click')
    await w.find('[data-testid="menu-forget"]').trigger('click')
    expect(w.find('[data-testid="forget-text"]').text()).toBe(
      "Forget Library a? The drive isn't changed."
    )
    w.unmount()
  })

  it('Settings → Storage lists the same libraries with the same actions', async () => {
    list = [lib('a'), lib('b', { available: false, access: 'read-only' })]
    stubApi()
    const store = useSharedLibrariesStore()
    await store.refresh()
    const w = mount(SharedLibrariesTable)
    await flushPromises()
    const rows = w.findAll('[data-testid="shared-library-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('/media/u/a')
    expect(rows[0].text()).toContain('Connected')
    expect(rows[1].text()).toContain('Read-only')
    expect(rows[1].text()).toContain('3 h ago')
    expect(rows[1].text()).toContain('never')
    expect(w.findAll('[data-testid="library-menu"]')).toHaveLength(2)
  })
})

describe('the Forget confirmation', () => {
  it('N = 3, M = 1', () => {
    expect(forgetConfirmText('Trip', { libraryChanges: 3, resolutions: 1 })).toBe(
      "Forget Trip? 3 changes from this library and 1 review-screen choice for it will be discarded. Your watch state on this PC isn't changed, and the drive isn't changed."
    )
  })

  it('N = 0, M = 2: only the review-screen part', () => {
    expect(forgetConfirmText('Trip', { libraryChanges: 0, resolutions: 2 })).toBe(
      "Forget Trip? 2 review-screen choices for it will be discarded. Your watch state on this PC isn't changed, and the drive isn't changed."
    )
  })

  it('N = 1, M = 0: only the changes part', () => {
    expect(forgetConfirmText('Trip', { libraryChanges: 1, resolutions: 0 })).toBe(
      "Forget Trip? 1 change from this library will be discarded. Your watch state on this PC isn't changed, and the drive isn't changed."
    )
  })

  it('N = 0, M = 0: no warning, just the plain confirmation', () => {
    expect(forgetConfirmText('Trip', { libraryChanges: 0, resolutions: 0 })).toBe(
      "Forget Trip? The drive isn't changed."
    )
  })

  it('the dialog: plain first; main answers needsConfirm, the warning shows, the second Forget confirms', async () => {
    const forget = vi
      .fn()
      .mockResolvedValueOnce({
        needsConfirm: true,
        pendingCount: { libraryChanges: 3, resolutions: 1 }
      })
      .mockResolvedValueOnce({ needsConfirm: false })
    stubApi({ sharedLibraryForget: forget })
    const w = mount(ForgetLibraryDialog, { props: { library: { libraryId: 'x', name: 'Trip' } } })
    expect(w.find('[data-testid="forget-text"]').text()).toBe(
      "Forget Trip? The drive isn't changed."
    )
    expect(w.findAll('button').map((b) => b.text())).toEqual(['Cancel', 'Forget'])
    await w.find('[data-testid="forget-confirm"]').trigger('click')
    await flushPromises()
    expect(forget).toHaveBeenLastCalledWith('x', undefined)
    expect(w.find('[data-testid="forget-text"]').text()).toContain(
      '3 changes from this library and 1 review-screen choice for it will be discarded'
    )
    expect(w.emitted('forgotten')).toBeUndefined()
    await w.find('[data-testid="forget-confirm"]').trigger('click')
    await flushPromises()
    expect(forget).toHaveBeenLastCalledWith('x', { confirmDropPending: true })
    expect(w.emitted('forgotten')).toEqual([['x']])
  })
})

describe('the found-on-a-drive toast', () => {
  const found: SharedLibraryFound = {
    volume: 'KINGSTON',
    dir: '/media/u/KINGSTON',
    candidates: [
      {
        root: '/media/u/KINGSTON/Anime',
        libraryId: 'aaaaaaaa-0000-4000-8000-000000000001',
        name: 'Anime',
        ownerNickname: 'friend',
        ownerProvider: 'shikimori',
        mode: 'metadata',
        titleCount: 3,
        identity: 'choose',
        generation: 1
      }
    ]
  }

  it('reads "Shared Library \'<name>\' (<nickname>) found on <volume>"', () => {
    expect(foundText(found)).toBe("Shared Library 'Anime' (friend) found on KINGSTON")
  })

  it('the event queues a toast; Open hands its libraries to the open flow without a picker, which starts the identity check', async () => {
    const pick = vi.fn()
    const attach = vi.fn().mockResolvedValue({ ok: true, library: lib('x') })
    stubApi({ sharedLibraryPickAndDiscover: pick, sharedLibraryAttach: attach })
    const store = useSharedLibrariesStore()
    foundCb!(found)
    expect(store.found).toEqual([found])
    store.openFound(store.found[0])
    expect(store.found).toEqual([])
    expect(store.openingFound).toEqual(found)

    const w = mount(OpenLibraryDialog, { props: { found: store.openingFound } })
    await flushPromises()
    expect(pick).not.toHaveBeenCalled()
    expect(w.find('[data-testid="identity-warning"]').exists()).toBe(true)
    await w.find('[data-testid="use-videos"]').trigger('click')
    await flushPromises()
    // The poller's root, not whatever a hand-opened dialog last discovered.
    expect(attach).toHaveBeenCalledWith('aaaaaaaa-0000-4000-8000-000000000001', 'videos', 'found')
  })

  it('"Don\'t ask for this drive" remembers the libraryIds; a library attached meanwhile drops out', async () => {
    const dismiss = vi.fn().mockResolvedValue(undefined)
    stubApi({ sharedLibraryDismissPrompt: dismiss })
    const store = useSharedLibrariesStore()
    foundCb!(found)
    await store.dontAskFound(store.found[0])
    expect(dismiss).toHaveBeenCalledWith(['aaaaaaaa-0000-4000-8000-000000000001'])
    expect(store.found).toEqual([])

    foundCb!(found)
    list = [lib('aaaaaaaa-0000-4000-8000-000000000001')]
    await store.refresh()
    expect(store.found).toEqual([])
  })
})

describe("the detail page's Sync now (#584)", () => {
  const title = (animeId: number) => ({ animeId }) as AttachedLibraryTitle
  it('shows only for a title an owned or claimed library has in scope, and runs that title only', async () => {
    list = [
      lib('own', { role: 'owner', titles: [title(1)] }),
      lib('claim', { role: 'claim', titles: [title(2)] }),
      lib('foreign', { role: 'foreign', titles: [title(3)] }),
      lib('videos', { role: 'videos', mode: 'videos', titles: [title(4)] })
    ]
    const syncNow = vi.fn(async () => null)
    stubApi({ sharedLibrarySyncNow: syncNow })
    const store = useSharedLibrariesStore()
    await store.refresh()
    expect([1, 2, 3, 4, 5].map((id) => store.canSyncTitle(id))).toEqual([
      true,
      true,
      false,
      false,
      false
    ])
    await store.syncNow(1)
    expect(syncNow).toHaveBeenCalledWith({ animeId: 1 })
  })

  it('is offered for a v2 owned or claimed library too (#715 lifts #714’s v1-only gate)', async () => {
    list = [
      lib('v2-own', {
        role: 'owner',
        ownerProvider: 'anilist',
        layoutVersion: 2,
        titles: [title(1)]
      }),
      lib('v2-claim', {
        role: 'claim',
        ownerProvider: 'anilist',
        layoutVersion: 2,
        titles: [title(2)]
      }),
      lib('v1-own', { role: 'owner', titles: [title(3)] })
    ]
    stubApi()
    const store = useSharedLibrariesStore()
    await store.refresh()
    expect([1, 2, 3].map((id) => store.canSyncTitle(id))).toEqual([true, true, true])
  })
})

describe('an older copy (#789)', () => {
  const ID = 'aaaaaaaa-0000-4000-8000-000000000001'
  const older = (newestAvailable: boolean): SharedLibraryOlderReplica => ({
    newestRoot: '/Volumes/SANDISK USB/anime/Trip',
    newestVolume: 'SANDISK USB',
    newestAvailable,
    generation: 6,
    newestGeneration: 9,
    titleCount: 4,
    newestTitleCount: 5
  })
  const copyOf = (newestAvailable: boolean): AttachedLibraryOlderCopy => ({
    newestRoot: '/Volumes/SANDISK USB/anime/Trip',
    newestVolume: 'SANDISK USB',
    newestTitleCount: 5,
    titleCount: 4,
    newestAvailable
  })
  const candidate = (over: Partial<SharedLibraryCandidate> = {}): SharedLibraryCandidate => ({
    root: '/Users/m/Trip copy',
    libraryId: ID,
    name: 'Trip',
    ownerNickname: 'owner',
    ownerProvider: 'shikimori',
    mode: 'metadata',
    titleCount: 4,
    identity: 'owner',
    generation: 6,
    ...over
  })

  function dialog(
    candidates: SharedLibraryCandidate[],
    over: Record<string, unknown> = {}
  ): { w: ReturnType<typeof mount>; attach: ReturnType<typeof vi.fn> } {
    const attach = vi.fn().mockResolvedValue({ ok: true, library: lib(ID) })
    stubApi({
      sharedLibraryPickAndDiscover: vi.fn().mockResolvedValue({ dir: '/Users/m', candidates }),
      sharedLibraryAttach: attach,
      ...over
    })
    return { w: mount(OpenLibraryDialog), attach }
  }

  it('the dialog shows the older-copy confirm; Cancel attaches nothing', async () => {
    const { w, attach } = dialog([candidate({ olderThan: older(false) })])
    await flushPromises()
    expect(w.find('[data-testid="older-copy-title"]').text()).toBe(
      'This copy of Trip is older than the one you last used'
    )
    expect(w.find('[data-testid="older-copy-text"]').text()).toBe(
      "The newest copy this PC has read is on SANDISK USB (5 titles; this copy has 4). Titles and progress added there won't show while you use this copy. Nothing on this PC is changed."
    )
    expect(w.find('[data-testid="use-newest"]').exists()).toBe(false)
    await w.find('[data-testid="open-cancel"]').trigger('click')
    expect(w.emitted('close')).toHaveLength(1)
    expect(attach).not.toHaveBeenCalled()
  })

  it('Open anyway sends confirmOlder: true', async () => {
    const { w, attach } = dialog([candidate({ olderThan: older(false) })])
    await flushPromises()
    await w.find('[data-testid="open-anyway"]').trigger('click')
    await flushPromises()
    expect(attach).toHaveBeenCalledWith(ID, undefined, undefined, { confirmOlder: true })
    expect(w.text()).toContain('Opened Library')
  })

  it('Open anyway on a no-account PC goes on through the identity check, then confirms', async () => {
    const { w, attach } = dialog([candidate({ identity: 'choose', olderThan: older(false) })])
    await flushPromises()
    await w.find('[data-testid="open-anyway"]').trigger('click')
    await flushPromises()
    expect(attach).not.toHaveBeenCalled()
    await w.find('[data-testid="use-videos"]').trigger('click')
    await flushPromises()
    expect(attach).toHaveBeenCalledWith(ID, 'videos', undefined, { confirmOlder: true })
  })

  it('with the newer copy connected, Use <volume> instead switches there and attaches nothing', async () => {
    const switchTo = vi.fn().mockResolvedValue({ ok: true, library: lib(ID) })
    const { w, attach } = dialog([candidate({ olderThan: older(true) })], {
      sharedLibrarySwitchToNewest: switchTo
    })
    await flushPromises()
    const use = w.find('[data-testid="use-newest"]')
    expect(use.text()).toBe('Use SANDISK USB instead')
    await use.trigger('click')
    await flushPromises()
    expect(switchTo).toHaveBeenCalledWith(ID)
    expect(attach).not.toHaveBeenCalled()
  })

  it("main's refusal (olderReplica) shows the same confirm", async () => {
    const attach = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'older', olderReplica: older(false) })
      .mockResolvedValueOnce({ ok: true, library: lib(ID) })
    const { w } = dialog([candidate()], { sharedLibraryAttach: attach })
    await flushPromises()
    expect(attach).toHaveBeenCalledTimes(1)
    expect(w.find('[data-testid="older-copy-title"]').exists()).toBe(true)
    await w.find('[data-testid="open-anyway"]').trigger('click')
    await flushPromises()
    expect(attach).toHaveBeenLastCalledWith(ID, undefined, undefined, { confirmOlder: true })
  })

  it('the choose list marks an older one with "Older copy"', async () => {
    const { w } = dialog([
      candidate({ olderThan: older(false) }),
      candidate({ root: '/Users/m/Other', libraryId: 'bbbbbbbb-0000-4000-8000-000000000002' })
    ])
    await flushPromises()
    const rows = w.findAll('[data-testid="library-candidate"]')
    expect(rows.map((r) => r.find('[data-testid="candidate-older-copy"]').exists())).toEqual([
      true,
      false
    ])
    expect(rows[0].find('[data-testid="candidate-older-copy"]').text()).toBe('Older copy')
    // The store's tooltip, as the tab and the Settings row show it.
    expect(rows[0].find('[data-testid="candidate-older-copy"]').attributes('title')).toBe(
      'Older than the copy on SANDISK USB'
    )
  })

  it('the badge and note render from olderCopy, in the section and the Settings row; no Switch back until the newer one is seen', async () => {
    list = [lib(ID, { name: 'Trip', olderCopy: copyOf(false) }), lib('b')]
    stubApi()
    const w = mount(SharedLibrariesTab, { props: { starredIds: new Set<number>() } })
    await flushPromises()
    const sections = w.findAll('[data-testid="shared-library-section"]')
    const badge = sections[0].find('[data-testid="older-copy-badge"]')
    expect(badge.text()).toBe('Older copy')
    expect(badge.attributes('title')).toBe('Older than the copy on SANDISK USB')
    expect(sections[0].find('[data-testid="older-copy-note"]').text()).toBe(
      "This is an older copy of Trip. The newest copy this PC used is on SANDISK USB. Titles added there don't show here."
    )
    expect(sections[0].find('[data-testid="switch-back"]').exists()).toBe(false)
    expect(sections[1].find('[data-testid="older-copy-badge"]').exists()).toBe(false)
    expect(sections[1].find('[data-testid="older-copy-note"]').exists()).toBe(false)

    const t = mount(SharedLibrariesTable)
    await flushPromises()
    const rows = t.findAll('[data-testid="shared-library-row"]')
    expect(rows[0].find('[data-testid="settings-older-copy-badge"]').text()).toBe('Older copy')
    expect(rows[1].find('[data-testid="settings-older-copy-badge"]').exists()).toBe(false)
  })

  it('Switch back calls sharedLibrarySwitchToNewest; a failure shows an inline error with Retry, and the titles stay', async () => {
    list = [
      lib(ID, {
        name: 'Trip',
        olderCopy: copyOf(true),
        titles: [
          {
            animeId: 1,
            name: 'Frieren',
            anime: {
              id: 1,
              title: 'Frieren',
              titles: {},
              posterUrlSmall: '',
              numberOfEpisodes: 1,
              type: 'tv',
              typeTitle: 'TV',
              year: 2023,
              season: 'fall'
            },
            hasPoster: false,
            onThisPc: false,
            itemCount: 1,
            mkvCount: 0,
            play: { any: null, withoutFfmpeg: null }
          }
        ]
      })
    ]
    const switchTo = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: 'it no longer holds Trip.' })
      .mockResolvedValueOnce({ ok: true, library: lib(ID) })
    stubApi({ sharedLibrarySwitchToNewest: switchTo })
    const w = mount(SharedLibrariesTab, { props: { starredIds: new Set<number>() } })
    await flushPromises()
    const button = w.find('[data-testid="switch-back"]')
    expect(button.text()).toBe('Switch back to SANDISK USB')
    await button.trigger('click')
    await flushPromises()
    expect(switchTo).toHaveBeenCalledWith(ID)
    expect(w.find('[data-testid="switch-back-error"]').text()).toContain(
      "Couldn't switch to SANDISK USB: it no longer holds Trip."
    )
    expect(w.findAll('[data-testid="drive-title"]')).toHaveLength(1)
    await w.find('[data-testid="switch-back-retry"]').trigger('click')
    await flushPromises()
    expect(switchTo).toHaveBeenCalledTimes(2)
    expect(w.find('[data-testid="switch-back-error"]').exists()).toBe(false)
  })

  it('syncStatusText gives the olderReplica parts; behind 0 adds nothing', () => {
    const last = (olderReplica?: { behind: number; written: boolean }): SyncLibraryResult => ({
      libraryId: 'a',
      drive: 'ok',
      shikimori: 'ok',
      counts: { applied: 0, conflicts: 0, clamped: 0 },
      waitingMalIds: [],
      rewatchesSuperseded: 0,
      ...(olderReplica ? { olderReplica } : {})
    })
    const text = (r: SyncLibraryResult): string => syncStatusText({ last: r, needReview: 0 })
    expect(text(last({ behind: 3, written: true }))).toBe(
      '0 changes synced, Updated 3 older values on this drive from this PC'
    )
    expect(text(last({ behind: 1, written: true }))).toBe(
      '0 changes synced, Updated 1 older value on this drive from this PC'
    )
    expect(
      text({
        ...last({ behind: 2, written: false }),
        drive: 'error',
        driveReason: 'write-failed-read-only'
      })
    ).toBe("Couldn't write to the drive, 2 values on this drive are older than on this PC")
    expect(text(last({ behind: 0, written: false }))).toBe('0 changes synced')
    expect(text(last())).toBe('0 changes synced')
  })

  it('the store raises the newer-copy toast once per false → true flip, Not now hides it, and it never switches on its own', async () => {
    const switchTo = vi.fn()
    let changedCb: (() => void) | null = null
    list = [lib(ID, { name: 'Trip', olderCopy: copyOf(false) })]
    stubApi({
      sharedLibrarySwitchToNewest: switchTo,
      onSharedLibrariesChanged: (cb: () => void) => {
        changedCb = cb
        return () => {}
      }
    })
    const store = useSharedLibrariesStore()
    await store.refresh()
    expect(store.newerReplicas).toEqual([])

    const flip = async (newestAvailable: boolean): Promise<void> => {
      list = [lib(ID, { name: 'Trip', olderCopy: copyOf(newestAvailable) })]
      changedCb!()
      await flushPromises()
    }
    await flip(true)
    expect(store.newerReplicas.map((l) => l.libraryId)).toEqual([ID])
    expect(newerReplicaText('Trip', copyOf(true))).toBe('A newer copy of Trip is on SANDISK USB')
    // Still true: no second toast once dismissed.
    store.dropNewer(ID)
    await flip(true)
    expect(store.newerReplicas).toEqual([])
    // Gone and back: one more.
    await flip(false)
    await flip(true)
    expect(store.newerReplicas.map((l) => l.libraryId)).toEqual([ID])
    expect(switchTo).not.toHaveBeenCalled()
  })

  it('an older copy opened while the newer one is connected raises no toast (the section button is there)', async () => {
    list = []
    stubApi()
    const store = useSharedLibrariesStore()
    await store.refresh()
    list = [lib(ID, { name: 'Trip', olderCopy: copyOf(true) })]
    await store.refresh()
    expect(store.newerReplicas).toEqual([])
  })
})
