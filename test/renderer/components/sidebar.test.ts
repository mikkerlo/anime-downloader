// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import Sidebar from '../../../src/renderer/src/components/shared/Sidebar.vue'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { useTrackersStore } from '../../../src/renderer/src/stores/trackers'
import { useShikimoriStore } from '../../../src/renderer/src/stores/shikimori'
import { useSettingsStore } from '../../../src/renderer/src/stores/settings'
import { VIEW_SOURCES } from '../../../src/renderer/src/components/shared/view-sources'

// The chip reads `useTrackersStore` (#699): the primary account's user, and
// `aggregateSyncState` across every connected tracker.

const SHIKI_USER: TrackerUser = { id: 1, nickname: 'mikkerlo', avatar: 'https://shiki/a.png' }
const ANILIST_USER: TrackerUser = { id: 7, nickname: 'ani-fan', avatar: 'https://anilist/b.png' }

function account(trackerId: TrackerId, user: TrackerUser | null): TrackerAccount {
  return {
    trackerId,
    user,
    hasCredentials: user !== null,
    sessionExpired: false,
    needsSetup: false,
    credentialState: user ? 'ok' : 'none'
  }
}

function accountsState(
  connected: Partial<Record<TrackerId, TrackerUser>>,
  primary: TrackerId | null
): TrackerAccountsState {
  return {
    accounts: (['shikimori', 'anilist', 'mal'] as TrackerId[]).map((id) =>
      account(id, connected[id] ?? null)
    ),
    primary,
    mirror: {},
    featureSources: {},
    newTrackerCardsEnabled: false
  }
}

function status(over: Partial<TrackerSyncStatus> = {}): TrackerSyncStatus {
  return {
    state: 'idle',
    queueLength: 0,
    lastSyncAt: 0,
    lastSyncError: null,
    sessionExpired: false,
    needsSetup: false,
    ...over
  }
}

type Handler<T> = (payload: T) => void

interface Rig {
  emitSyncStatus: (trackerId: TrackerId, s: TrackerSyncStatus) => void
  emitQueue: (trackerId: TrackerId, length: number) => void
  emitAccounts: (next: TrackerAccountsState) => void
  emitReconcile: (e: TrackerReconcileProgressEvent) => void
  /** `tracker:reconcile-*` (#774): `start` answers `reviewState`. */
  reconcileCancel: ReturnType<typeof vi.fn>
  reviewState: TrackerReconcileState
}

let rig: Rig
let wrapper: VueWrapper | null = null

function stubApi(
  initial: TrackerAccountsState,
  syncByTracker: Partial<Record<TrackerId, TrackerSyncStatus>> = {}
): void {
  const syncHandlers: Handler<TrackerSyncStatusEvent>[] = []
  const queueHandlers: Handler<TrackerOfflineQueueChangedEvent>[] = []
  const accountHandlers: Handler<TrackerAccountsState>[] = []
  const reconcileHandlers: Handler<TrackerReconcileProgressEvent>[] = []
  const reconcileCancel = vi.fn(async () => undefined)
  const sub =
    <T>(list: Handler<T>[]) =>
    (cb: Handler<T>) => {
      list.push(cb)
      return () => {}
    }
  // The downloads + shikimori stores subscribe to `window.api.on*` at setup.
  // A permissive stub returns a no-op unsubscribe handle for any other access.
  // The getters the stores await are explicit, so their replies are real
  // payloads, not the fallback's function.
  ;(window as unknown as { api: unknown }).api = new Proxy(
    {
      shikimoriGetSyncStatus: async () => ({
        state: 'idle',
        queueLength: 0,
        lastSyncAt: 0,
        lastSyncError: null,
        sessionExpired: false
      }),
      trackerListAccounts: async () => initial,
      trackerGetSyncStatus: async (id: TrackerId) => syncByTracker[id] ?? status(),
      trackerGetRates: async (id: TrackerId) => ({ trackerId: id, entries: [], queuedAfter: {} }),
      onTrackerSyncStatus: sub(syncHandlers),
      onTrackerOfflineQueueChanged: sub(queueHandlers),
      onTrackerAccountsChanged: sub(accountHandlers),
      onTrackerReconcileProgress: sub(reconcileHandlers),
      trackerReconcileStart: async () => rig.reviewState,
      trackerReconcileApply: async () => rig.reviewState,
      trackerReconcileGet: async () => rig.reviewState,
      trackerReconcileCancel: reconcileCancel
    } as Record<string, unknown>,
    {
      get: (target, prop) => target[prop as string] ?? (() => () => {})
    }
  )
  rig = {
    emitSyncStatus: (trackerId, s) => syncHandlers.forEach((h) => h({ trackerId, status: s })),
    emitQueue: (trackerId, length) =>
      queueHandlers.forEach((h) => h({ trackerId, length, queuedAfter: {} })),
    emitAccounts: (next) => accountHandlers.forEach((h) => h(next)),
    emitReconcile: (e) => reconcileHandlers.forEach((h) => h(e)),
    reconcileCancel,
    reviewState: {
      trackerId: 'anilist',
      primary: 'shikimori',
      phase: 'ready',
      readError: null,
      canRemove: true,
      rows: [],
      targets: []
    }
  }
}

async function mountSidebar(): Promise<VueWrapper> {
  wrapper = mount(Sidebar, { attachTo: document.body })
  // The trackers store's accounts pull, then each connected tracker's load.
  await flushPromises()
  return wrapper
}

const popover = (w: VueWrapper) => w.find('[data-testid="sync-popover"]')

// The "Lists" group: the nav group with a heading.
const listsGroup = (w: VueWrapper) =>
  w.findAll('nav.nav-group').find((n) => n.find('.nav-label').exists())
const listItems = (w: VueWrapper): string[] =>
  listsGroup(w)
    ?.findAll('.nav-item span')
    .map((s) => s.text()) ?? []
const listButton = (w: VueWrapper, label: string) =>
  listsGroup(w)!
    .findAll('.nav-item')
    .find((b) => b.text() === label)!

beforeEach(() => {
  stubApi(accountsState({}, null))
  setActivePinia(createPinia())
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('Sidebar', () => {
  it('marks the nav item for the current view as active and tracks changes', async () => {
    const library = useLibraryStore()
    library.navigate('home')

    const w = await mountSidebar()

    const activeLabel = () => w.find('.nav-item.active span').text()
    expect(w.findAll('.nav-item.active')).toHaveLength(1)
    expect(activeLabel()).toBe('Home')

    library.navigate('library')
    await w.vm.$nextTick()
    expect(w.findAll('.nav-item.active')).toHaveLength(1)
    expect(activeLabel()).toBe('Library')
  })

  it('hides the "Lists" nav group and user chip until a tracker is connected', async () => {
    const w = await mountSidebar()
    expect(w.find('.nav-label').exists()).toBe(false)
    expect(w.find('.user-chip').exists()).toBe(false)

    // The group is the trackers store's `anyAccount` (#707), like the chip.
    rig.emitAccounts(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
    await flushPromises()
    expect(w.find('.nav-label').text()).toBe('Lists')
    expect(listItems(w)).toEqual(['Shikimori', 'History', 'For You', 'Friends', 'Calendar'])
    expect(w.find('.user-chip').exists()).toBe(true)
  })

  describe('the "Lists" group (#707): one item per view a connected tracker can fill', () => {
    const MAL_USER: TrackerUser = { id: 3, nickname: 'mal-me', avatar: null }
    const saved = { ...VIEW_SOURCES }
    afterEach(() => {
      Object.assign(VIEW_SOURCES, saved)
    })

    it('a Shikimori user keeps the four items, and the list item opens the list page', async () => {
      // The Shikimori login alone no longer gates anything here.
      useShikimoriStore().user = null
      stubApi(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
      const library = useLibraryStore()
      const w = await mountSidebar()

      expect(w.find('.nav-label').text()).toBe('Lists')
      expect(listItems(w)).toEqual(['Shikimori', 'History', 'For You', 'Friends', 'Calendar'])
      await listButton(w, 'Shikimori').trigger('click')
      expect(library.currentView).toBe('tracker-list')
      expect(listButton(w, 'Shikimori').classes()).toContain('active')
    })

    it('AniList-only: the group shows with an "AniList" list item, For You (#711), Friends (#712) and Calendar (#709)', async () => {
      stubApi(accountsState({ anilist: ANILIST_USER }, 'anilist'))
      const w = await mountSidebar()

      expect(w.find('.nav-label').text()).toBe('Lists')
      expect(listItems(w)).toEqual(['AniList', 'History', 'For You', 'Friends', 'Calendar'])
    })

    it('AniList-only with the calendar row back at its T9 value: no Calendar', async () => {
      // #709's mutation control: the Calendar item is there only because the
      // row was created widened.
      VIEW_SOURCES.calendar = ['shikimori']
      stubApi(accountsState({ anilist: ANILIST_USER }, 'anilist'))
      const w = await mountSidebar()
      expect(listItems(w)).toEqual(['AniList', 'History', 'For You', 'Friends'])
    })

    it('AniList-only with the friends row back at its T9 value: no Friends', async () => {
      // #712's mutation control: the Friends item is there only because the
      // row is widened.
      VIEW_SOURCES.friends = ['shikimori']
      stubApi(accountsState({ anilist: ANILIST_USER }, 'anilist'))
      const w = await mountSidebar()
      expect(listItems(w)).toEqual(['AniList', 'History', 'For You', 'Calendar'])
    })

    it('the History item (#864) opens its page, and an empty history row hides it', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
      const library = useLibraryStore()
      let w = await mountSidebar()
      await listButton(w, 'History').trigger('click')
      expect(library.currentView).toBe('activity-history')
      w.unmount()
      setActivePinia(createPinia())
      VIEW_SOURCES.history = []
      stubApi(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
      w = await mountSidebar()
      expect(listItems(w)).toEqual(['Shikimori', 'For You', 'Friends', 'Calendar'])
    })

    it('AniList-only and MAL-only with the forYou row back at its T9 value: no For You', async () => {
      // #711's mutation control: the item is there only because the row is widened.
      VIEW_SOURCES.forYou = ['shikimori']
      stubApi(accountsState({ anilist: ANILIST_USER }, 'anilist'))
      let w = await mountSidebar()
      expect(listItems(w)).toEqual(['AniList', 'History', 'Friends', 'Calendar'])
      w.unmount()
      setActivePinia(createPinia())
      stubApi(accountsState({ mal: MAL_USER }, 'mal'))
      w = await mountSidebar()
      expect(listItems(w)).toEqual(['MyAnimeList'])
    })

    it('Shikimori + AniList, Shikimori primary: Friends shows as with AniList primary', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'shikimori'))
      const w = await mountSidebar()
      expect(listItems(w)).toEqual(['Shikimori', 'History', 'For You', 'Friends', 'Calendar'])
    })

    it('MAL-only: the list item and For You (#711), and no Calendar or Friends (MAL has neither)', async () => {
      stubApi(accountsState({ mal: MAL_USER }, 'mal'))
      const w = await mountSidebar()
      expect(w.find('.nav-label').text()).toBe('Lists')
      expect(listItems(w)).toEqual(['MyAnimeList', 'For You'])
    })

    it('MAL-only with MAL in VIEW_SOURCES.friends: still no Friends (getFriends marks MAL ❌)', async () => {
      VIEW_SOURCES.friends = ['shikimori', 'anilist', 'mal']
      stubApi(accountsState({ mal: MAL_USER }, 'mal'))
      const w = await mountSidebar()
      expect(listItems(w)).not.toContain('Friends')
    })

    it('MAL-only with MAL in VIEW_SOURCES.calendar: still no Calendar (getCalendar marks MAL ❌)', async () => {
      VIEW_SOURCES.calendar = ['shikimori', 'anilist', 'mal']
      stubApi(accountsState({ mal: MAL_USER }, 'mal'))
      const w = await mountSidebar()
      expect(listItems(w)).not.toContain('Calendar')
    })

    it('Shikimori + AniList, AniList primary: Calendar, For You and Friends all show', async () => {
      // `featureSource('forYou')` is AniList here, which For You renders since #711.
      stubApi(accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'anilist'))
      const w = await mountSidebar()
      expect(listItems(w)).toEqual(['AniList', 'History', 'For You', 'Friends', 'Calendar'])
    })

    it('with no account the group is hidden, and the null-source gates evaluate without error', async () => {
      VIEW_SOURCES.calendar = ['shikimori', 'anilist', 'mal']
      VIEW_SOURCES.forYou = ['shikimori', 'anilist', 'mal']
      const w = await mountSidebar()
      expect(w.find('.nav-label').exists()).toBe(false)
      expect(listItems(w)).toEqual([])
    })
  })

  describe('one tracker: the chip as it always was, no popover', () => {
    it('reflects the real Shikimori sync state in the footer chip', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
      const w = await mountSidebar()

      expect(w.find('.u-name').text()).toBe('mikkerlo')
      expect(w.find('img.user-avatar').attributes('src')).toBe('https://shiki/a.png')
      // Empty offline queue → green "Synced", a status line and not a button.
      expect(w.find('.u-sync').text()).toBe('Synced')
      expect(w.find('.u-sync').element.tagName).toBe('DIV')
      expect(w.find('.u-sync').classes()).not.toContain('offline')

      // Pending offline changes must NOT read "Synced" (the reviewed nit).
      rig.emitQueue('shikimori', 2)
      await w.vm.$nextTick()
      expect(w.find('.u-sync').classes()).toContain('offline')
      expect(w.find('.u-sync').text()).toBe('2 pending')

      rig.emitSyncStatus('shikimori', status({ state: 'syncing', queueLength: 2 }))
      await w.vm.$nextTick()
      expect(w.find('.u-sync').text()).toBe('Syncing…')

      await w.find('.u-sync').trigger('click')
      await w.find('.user-chip').trigger('click')
      expect(popover(w).exists()).toBe(false)
    })

    it('surfaces an expired session on the chip even with an empty queue', async () => {
      // Gated on `sessionExpired` alone: the drain returns immediately on an
      // empty queue, so an expired user with nothing pending would otherwise
      // see a green "Synced" and no indication anywhere (#244).
      stubApi(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
      const library = useLibraryStore()
      const w = await mountSidebar()

      rig.emitSyncStatus('shikimori', status({ sessionExpired: true }))
      await w.vm.$nextTick()

      const chip = w.find('.u-sync')
      expect(chip.classes()).toContain('expired')
      expect(chip.text()).toBe('Session expired')
      expect(chip.attributes('title')).toBe('Shikimori rejected the stored session — sign in again')

      await chip.trigger('click')
      expect(popover(w).exists()).toBe(false)
      expect(library.currentView).toBe('settings')
      expect(library.pendingSettingsTab).toBe('trackers')
      expect(library.pendingSettingsTrackerId).toBe('shikimori')
    })

    it('without Shikimori: the AniList account fills the chip with its own state', async () => {
      stubApi(accountsState({ anilist: ANILIST_USER }, 'anilist'), {
        anilist: status({ queueLength: 1 })
      })
      const w = await mountSidebar()

      expect(w.find('.nav-label').text()).toBe('Lists')
      expect(w.find('.u-name').text()).toBe('ani-fan')
      expect(w.find('img.user-avatar').attributes('src')).toBe('https://anilist/b.png')
      expect(w.find('.u-sync').text()).toBe('1 pending')
      expect(w.find('.u-sync').classes()).toContain('offline')

      rig.emitSyncStatus('anilist', status({ sessionExpired: true }))
      await w.vm.$nextTick()
      expect(w.find('.u-sync').text()).toBe('Session expired')
      expect(w.find('.u-sync').attributes('title')).toBe(
        'AniList rejected the stored session — sign in again'
      )
      const library = useLibraryStore()
      await w.find('.u-sync').trigger('click')
      expect(popover(w).exists()).toBe(false)
      expect(library.pendingSettingsTab).toBe('trackers')
      expect(library.pendingSettingsTrackerId).toBe('anilist')
    })

    it('falls back to the initial when the primary has no avatar', async () => {
      stubApi(accountsState({ anilist: { ...ANILIST_USER, avatar: null } }, 'anilist'))
      const w = await mountSidebar()
      expect(w.find('img.user-avatar').exists()).toBe(false)
      expect(w.find('div.user-avatar').text()).toBe('A')
    })

    // #731 review: a lone tracker in "Needs setup" (MAL with no client ID)
    // gets the same Settings deep link the expired chip has.
    it('a lone tracker in "Needs setup" is a button that deep-links to Settings', async () => {
      stubApi(accountsState({ mal: { id: 3, nickname: 'mal-me', avatar: null } }, 'mal'), {
        mal: status({ needsSetup: true })
      })
      const library = useLibraryStore()
      library.navigate('home')
      const w = await mountSidebar()

      const chip = w.find('.user-meta .u-sync')
      expect(chip.text()).toBe('Needs setup')
      expect(chip.element.tagName).toBe('BUTTON')
      expect(chip.classes()).toContain('offline')
      expect(chip.attributes('title')).toBe('MyAnimeList needs setup — open Settings')

      await chip.trigger('click')
      expect(popover(w).exists()).toBe(false)
      expect(library.currentView).toBe('settings')
      expect(library.pendingSettingsTab).toBe('trackers')
      expect(library.pendingSettingsTrackerId).toBe('mal')
    })
  })

  describe('two trackers: the worst state, and a popover per tracker', () => {
    it('reads the worst state and lists each tracker with its own state', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'shikimori'), {
        shikimori: status({ queueLength: 3 }),
        anilist: status({ sessionExpired: true })
      })
      const w = await mountSidebar()

      // The primary's account on the chip.
      expect(w.find('.u-name').text()).toBe('mikkerlo')
      const chip = w.find('.user-meta .u-sync')
      expect(chip.text()).toBe('Session expired')
      expect(chip.classes()).toContain('expired')
      expect(popover(w).exists()).toBe(false)

      await chip.trigger('click')
      const rows = popover(w).findAll('.sync-row')
      expect(rows.map((r) => r.attributes('data-tracker'))).toEqual(['shikimori', 'anilist'])
      expect(rows[0].find('.sync-row-name').text()).toBe('Shikimori')
      expect(rows[0].find('.u-sync').text()).toBe('3 pending')
      expect(rows[0].find('button').exists()).toBe(false)
      expect(rows[1].find('.sync-row-name').text()).toBe('AniList')
      expect(rows[1].find('.u-sync').text()).toBe('Session expired')
      expect(rows[1].find('button.sync-row-link').attributes('title')).toBe(
        'AniList rejected the stored session — sign in again'
      )
    })

    it('sums the pending counts when no tracker is expired', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'anilist'), {
        shikimori: status({ queueLength: 3 }),
        anilist: status({ queueLength: 2 })
      })
      const w = await mountSidebar()

      expect(w.find('.u-name').text()).toBe('ani-fan')
      expect(w.find('.user-meta .u-sync').text()).toBe('5 pending')
      expect(w.find('.user-meta .u-sync').classes()).toContain('offline')

      await w.find('.user-meta .u-sync').trigger('click')
      const labels = popover(w)
        .findAll('.sync-row .u-sync')
        .map((r) => r.text())
      expect(labels).toEqual(['3 pending', '2 pending'])
    })

    it('an overall "Session expired" opens the popover; the row deep-links; Esc returns focus', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'shikimori'), {
        anilist: status({ sessionExpired: true, queueLength: 2 })
      })
      const library = useLibraryStore()
      library.navigate('home')
      const w = await mountSidebar()

      const chip = w.find('.user-meta .u-sync')
      expect(chip.text()).toBe('Session expired')
      await chip.trigger('click')

      // The click opened the breakdown and parked no Settings tab.
      expect(popover(w).exists()).toBe(true)
      expect(chip.attributes('aria-expanded')).toBe('true')
      expect(library.currentView).toBe('home')
      expect(library.pendingSettingsTab).toBeNull()
      // An expired row with a queue shows its pending count beside its state.
      const anilistRow = popover(w).find('[data-tracker="anilist"]')
      expect(anilistRow.find('.sync-row-pending').text()).toBe('2 pending')

      // Esc closes, and focus returns to the chip.
      ;(w.find('.nav-item').element as HTMLElement).focus()
      expect(document.activeElement).not.toBe(chip.element)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      await flushPromises()
      expect(popover(w).exists()).toBe(false)
      expect(document.activeElement).toBe(chip.element)

      // An outside click on nothing focusable closes it too, and focus comes
      // back to the chip once the press's own focus change has landed.
      const settle = () => new Promise((r) => setTimeout(r, 0))
      await chip.trigger('click')
      expect(popover(w).exists()).toBe(true)
      ;(document.activeElement as HTMLElement | null)?.blur()
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      await flushPromises()
      expect(popover(w).exists()).toBe(false)
      await settle()
      expect(document.activeElement).toBe(chip.element)

      // An outside click on another control keeps that control's focus.
      await chip.trigger('click')
      expect(popover(w).exists()).toBe(true)
      const nav = w.find('.nav-item').element as HTMLElement
      nav.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      nav.focus()
      await settle()
      expect(popover(w).exists()).toBe(false)
      expect(document.activeElement).toBe(nav)

      // The expired row's button is the deep link.
      await chip.trigger('click')
      const link = popover(w).find('[data-tracker="anilist"] button.sync-row-link')
      expect(link.element.tagName).toBe('BUTTON')
      await link.trigger('click')
      expect(library.currentView).toBe('settings')
      expect(library.pendingSettingsTab).toBe('trackers')
      expect(library.pendingSettingsTrackerId).toBe('anilist')
      expect(popover(w).exists()).toBe(false)
    })

    it('a "Needs setup" row links to Settings too', async () => {
      stubApi(
        accountsState(
          { shikimori: SHIKI_USER, mal: { id: 3, nickname: 'm', avatar: null } },
          'shikimori'
        ),
        {
          mal: status({ needsSetup: true })
        }
      )
      const w = await mountSidebar()
      expect(w.find('.user-meta .u-sync').text()).toBe('Needs setup')
      await w.find('.user-meta .u-sync').trigger('click')
      const mal = popover(w).find('[data-tracker="mal"]')
      expect(mal.find('.sync-row-name').text()).toBe('MyAnimeList')
      expect(mal.find('.u-sync').text()).toBe('Needs setup')
      expect(mal.find('button.sync-row-link').exists()).toBe(true)
      await mal.find('button.sync-row-link').trigger('click')
      const library = useLibraryStore()
      expect(library.pendingSettingsTab).toBe('trackers')
      expect(library.pendingSettingsTrackerId).toBe('mal')
    })

    it('a tracker disconnecting back to one closes the popover and restores the plain chip', async () => {
      stubApi(accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'shikimori'))
      const w = await mountSidebar()
      await w.find('.user-meta .u-sync').trigger('click')
      expect(popover(w).exists()).toBe(true)

      rig.emitAccounts(accountsState({ shikimori: SHIKI_USER }, 'shikimori'))
      await flushPromises()
      expect(popover(w).exists()).toBe(false)
      expect(w.find('.user-meta .u-sync').element.tagName).toBe('DIV')
    })
  })

  describe('a reconcile review sending in the background (#774)', () => {
    const target = (over: Partial<TrackerReconcileTarget>): TrackerReconcileTarget => ({
      trackerId: 'anilist',
      sent: 0,
      failed: 0,
      total: 10,
      etaMs: null,
      error: null,
      settled: false,
      ...over
    })
    const applied = (
      over: Partial<TrackerReconcileProgressEvent>
    ): TrackerReconcileProgressEvent => ({
      trackerId: 'anilist',
      phase: 'apply',
      done: 0,
      total: 10,
      etaMs: null,
      target: 'anilist',
      failed: 0,
      queued: 0,
      ...over
    })

    /** Shikimori primary + AniList, the AniList review opened on `targets` and closed. */
    async function inBackground(
      targets: TrackerReconcileTarget[],
      statuses: Partial<Record<TrackerId, TrackerSyncStatus>> = {}
    ): Promise<VueWrapper> {
      stubApi(
        accountsState({ shikimori: SHIKI_USER, anilist: ANILIST_USER }, 'shikimori'),
        statuses
      )
      rig.reviewState = { ...rig.reviewState, targets }
      const w = await mountSidebar()
      const store = useTrackersStore()
      await store.openReconcileSheet('anilist')
      store.closeReconcile()
      await flushPromises()
      return w
    }
    const chip = (w: VueWrapper) => w.find('.user-meta .u-sync')

    it('one review row with one Open and one Stop, and a line per unfinished target with its ETA', async () => {
      const w = await inBackground([
        target({ sent: 120, total: 400, etaMs: 1_500_000 }),
        target({ trackerId: 'shikimori', sent: 3, total: 10 }),
        target({ trackerId: 'mal', sent: 5, total: 5, settled: true })
      ])
      await chip(w).trigger('click')
      const rows = popover(w).findAll('[data-testid="sync-review"]')
      expect(rows).toHaveLength(1)
      expect(rows[0].find('.sync-review-title').text()).toBe(
        'Reviewing AniList vs Shikimori (primary)'
      )
      expect(rows[0].findAll('[data-action="review-open"]')).toHaveLength(1)
      expect(rows[0].findAll('[data-action="review-stop"]')).toHaveLength(1)
      expect(rows[0].findAll('[data-testid="sync-review-target"]').map((x) => x.text())).toEqual([
        'AniList: 120 of 400 sent · about 25 min left',
        'Shikimori: 3 of 10 sent'
      ])
    })

    it('Open goes to Settings › Trackers for that tracker and opens its sheet', async () => {
      const w = await inBackground([target({ sent: 1 })])
      await chip(w).trigger('click')
      await popover(w).find('[data-action="review-open"]').trigger('click')
      await flushPromises()
      const library = useLibraryStore()
      expect(library.currentView).toBe('settings')
      expect(library.pendingSettingsTab).toBe('trackers')
      expect(library.pendingSettingsTrackerId).toBe('anilist')
      expect(useTrackersStore().reconcileOpenFor).toBe('anilist')
    })

    it('Stop asks first, then ends the review in main and the row goes', async () => {
      const w = await inBackground([target({ sent: 1 })])
      await chip(w).trigger('click')
      await popover(w).find('[data-action="review-stop"]').trigger('click')
      expect(rig.reconcileCancel).not.toHaveBeenCalled()
      expect(popover(w).find('[data-testid="sync-review-confirm"]').text()).toContain(
        'Stop sending? Up to 25 titles already queued still send.'
      )
      await popover(w).find('[data-action="review-stop-confirm"]').trigger('click')
      await flushPromises()
      expect(rig.reconcileCancel).toHaveBeenCalledWith('anilist')
      expect(popover(w).find('[data-testid="sync-review"]').exists()).toBe(false)
    })

    it('the chip: the queue plus what is left to queue, the queued page counted once: Syncing… 300 left', async () => {
      const w = await inBackground([target({ sent: 100, total: 400 })])
      rig.emitQueue('anilist', 25)
      rig.emitReconcile(applied({ done: 100, total: 400, queued: 25 }))
      await flushPromises()
      expect(chip(w).text()).toBe('Syncing… 300 left')
    })

    it('an empty queue between pages reads Syncing… N left, never Synced', async () => {
      const w = await inBackground([target({ sent: 4 })])
      expect(chip(w).text()).toBe('Syncing… 6 left')
      expect(chip(w).classes()).toContain('offline')
      await chip(w).trigger('click')
      expect(
        popover(w)
          .findAll('.sync-row .u-sync')
          .map((r) => r.text())
      ).toEqual(['Synced', 'Synced'])
    })

    it('Session expired and Needs setup keep their labels while a review remains', async () => {
      const expired = await inBackground([target({ sent: 4 })], {
        anilist: status({ sessionExpired: true })
      })
      expect(chip(expired).text()).toBe('Session expired')
      expired.unmount()
      wrapper = null
      setActivePinia(createPinia())
      const setup = await inBackground([target({ sent: 4 })], {
        shikimori: status({ needsSetup: true })
      })
      expect(chip(setup).text()).toBe('Needs setup')
    })

    it('a final event ends the lift: the chip reads as it did before the review', async () => {
      const w = await inBackground([target({ sent: 4 })])
      rig.emitReconcile(applied({ done: 10, final: true }))
      await flushPromises()
      expect(chip(w).text()).toBe('Synced')
      await chip(w).trigger('click')
      expect(popover(w).find('[data-testid="sync-review"]').exists()).toBe(false)
    })
  })

  it.each([
    [status(), 'Synced'],
    [status({ queueLength: 3 }), '3 pending'],
    [status({ state: 'syncing', queueLength: 3 }), 'Syncing…'],
    [status({ sessionExpired: true }), 'Session expired'],
    [status({ needsSetup: true }), 'Needs setup']
  ])('Shikimori only, no review: the chip reads as before #774 (%#)', async (s, label) => {
    stubApi(accountsState({ shikimori: SHIKI_USER }, 'shikimori'), { shikimori: s })
    const w = await mountSidebar()
    expect(w.find('.user-meta .u-sync').text()).toBe(label)
  })

  it('shows the update banner even when logged out (it is not gated on login)', async () => {
    // Updates are app-level, not tied to a tracker — a logged-out user with no
    // `.user-chip` footer must still see the banner pinned at the bottom.
    const settings = useSettingsStore()
    settings.updateStatus = { status: 'available', version: '4.1.12' }

    const w = await mountSidebar()
    expect(w.find('.user-chip').exists()).toBe(false)
    expect(w.find('.update-banner').exists()).toBe(true)
  })
})

// #805: the global Back/Forward pair in the logo row, and the re-click rule.
describe('Sidebar — Back/Forward', () => {
  const back = (w: VueWrapper) => w.find<HTMLButtonElement>('[data-testid="nav-back"]')
  const forward = (w: VueWrapper) => w.find<HTMLButtonElement>('[data-testid="nav-forward"]')
  const navButton = (w: VueWrapper, label: string) =>
    w.findAll('.nav-item').find((b) => b.text() === label)!

  it('both start disabled, with the platform shortcut in the tooltip', async () => {
    const w = await mountSidebar()
    expect(back(w).element.disabled).toBe(true)
    expect(forward(w).element.disabled).toBe(true)
    expect(back(w).attributes('aria-label')).toBe('Back')
    expect(forward(w).attributes('aria-label')).toBe('Forward')
    expect(back(w).attributes('title')).toBe('Back (Alt+←)')
    expect(forward(w).attributes('title')).toBe('Forward (Alt+→)')
  })

  it('Back after an open, then Forward reopens the title', async () => {
    const library = useLibraryStore()
    const w = await mountSidebar()
    await navButton(w, 'Search').trigger('click')
    library.openAnime(1)
    await w.vm.$nextTick()
    expect(back(w).element.disabled).toBe(false)
    expect(forward(w).element.disabled).toBe(true)

    await back(w).trigger('click')
    expect(library.activeAnimeId).toBe(null)
    expect(forward(w).element.disabled).toBe(false)

    await forward(w).trigger('click')
    expect(library.currentView).toBe('search')
    expect(library.activeAnimeId).toBe(1)
    expect(forward(w).element.disabled).toBe(true)
  })

  it("re-clicking the active view's item goes to its root; another item keeps its title", async () => {
    const library = useLibraryStore()
    const w = await mountSidebar()
    await navButton(w, 'Search').trigger('click')
    library.openAnime(1)
    await navButton(w, 'Library').trigger('click')
    await navButton(w, 'Search').trigger('click')
    expect(library.activeAnimeId).toBe(1)

    await navButton(w, 'Search').trigger('click')
    expect(library.currentView).toBe('search')
    expect(library.activeAnimeId).toBe(null)
    await back(w).trigger('click')
    expect(library.activeAnimeId).toBe(1)
  })
})
