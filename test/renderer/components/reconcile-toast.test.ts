// @vitest-environment happy-dom
// The summary toast of a reconcile review that finished in the background
// (#774): its text with zero parts left out, Open review and Dismiss, and the
// bottom slot it shares with the cleanup and found-library toasts, which it
// waits behind while `SyncToast` is raised above it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { defineComponent, h, ref } from 'vue'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import { createPinia, setActivePinia, storeToRefs } from 'pinia'
import ReconcileToast from '../../../src/renderer/src/components/trackers/ReconcileToast.vue'
import SyncToast from '../../../src/renderer/src/components/sync/SyncToast.vue'
import { useTrackersStore, type ReconcileSummary } from '../../../src/renderer/src/stores/trackers'
import { useLibraryStore } from '../../../src/renderer/src/stores/library'
import { useSyncStore } from '../../../src/renderer/src/stores/sync'
import { accountsState, trackersApi } from '../../helpers/trackers-api'

enableAutoUnmount(afterEach)

const APP_VUE = resolve(__dirname, '../../../src/renderer/src/App.vue')

const state: TrackerReconcileState = {
  trackerId: 'anilist',
  primary: 'shikimori',
  phase: 'ready',
  readError: null,
  canRemove: true,
  rows: [],
  targets: []
}

beforeEach(() => {
  const trackers = trackersApi({ accounts: accountsState(['shikimori', 'anilist']) })
  const api: Record<string, unknown> = {
    ...trackers.api,
    trackerReconcileStart: async () => state,
    trackerReconcileGet: async () => state,
    syncListConflicts: async () => []
  }
  ;(window as unknown as { api: unknown }).api = new Proxy(api, {
    get: (target, prop, recv) => (prop in target ? Reflect.get(target, prop, recv) : () => () => {})
  })
  setActivePinia(createPinia())
})

function finished(summary: ReconcileSummary, id: TrackerId = 'anilist'): void {
  const store = useTrackersStore()
  store.reconcileFinished = { ...store.reconcileFinished, [id]: summary }
}

const text = (w: ReturnType<typeof mount>) => w.find('[data-testid="reconcile-toast-text"]').text()

describe('the summary toast', () => {
  it('reads "AniList review finished: 395 sent · 3 not sent · 2 to choose again"', async () => {
    finished({ sent: 395, notSent: 3, chooseAgain: 2 })
    const w = mount(ReconcileToast)
    await flushPromises()
    expect(text(w)).toBe('AniList review finished: 395 sent · 3 not sent · 2 to choose again')
  })

  it('leaves zero parts out', async () => {
    finished({ sent: 12, notSent: 0, chooseAgain: 0 })
    const w = mount(ReconcileToast)
    await flushPromises()
    expect(text(w)).toBe('AniList review finished: 12 sent')
    finished({ sent: 0, notSent: 4, chooseAgain: 1 })
    await flushPromises()
    expect(text(w)).toBe('AniList review finished: 4 not sent · 1 to choose again')
  })

  it('shows nothing with no finished review', async () => {
    const w = mount(ReconcileToast)
    await flushPromises()
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(false)
  })

  it('two finished reviews: one toast, the first first', async () => {
    finished({ sent: 1, notSent: 0, chooseAgain: 0 }, 'mal')
    finished({ sent: 2, notSent: 0, chooseAgain: 0 }, 'anilist')
    const w = mount(ReconcileToast)
    await flushPromises()
    expect(w.findAll('[data-testid="reconcile-toast"]')).toHaveLength(1)
    expect(text(w)).toBe('MyAnimeList review finished: 1 sent')
    await w.find('[data-action="dismiss"]').trigger('click')
    expect(text(w)).toBe('AniList review finished: 2 sent')
  })

  it('Open review goes to Settings › Trackers and opens the sheet, which clears the summary', async () => {
    finished({ sent: 3, notSent: 0, chooseAgain: 0 })
    const w = mount(ReconcileToast)
    await flushPromises()
    await w.find('[data-action="open-review"]').trigger('click')
    await flushPromises()
    const library = useLibraryStore()
    expect(library.currentView).toBe('settings')
    expect(library.pendingSettingsTab).toBe('trackers')
    expect(library.pendingSettingsTrackerId).toBe('anilist')
    const store = useTrackersStore()
    expect(store.reconcileOpenFor).toBe('anilist')
    expect(store.reconcileFinished).toEqual({})
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(false)
  })

  it('Dismiss clears the summary', async () => {
    finished({ sent: 3, notSent: 0, chooseAgain: 0 })
    const w = mount(ReconcileToast)
    await flushPromises()
    await w.find('[data-action="dismiss"]').trigger('click')
    expect(useTrackersStore().reconcileFinished).toEqual({})
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(false)
  })
})

describe('the bottom slot', () => {
  // App.vue's wiring of the slot, read back from its template below.
  const cleanupToast = ref<object | null>(null)
  const found = ref<object[]>([])
  const Host = defineComponent({
    setup() {
      const { anyReconcileFinished } = storeToRefs(useTrackersStore())
      return () => [
        h(ReconcileToast, { blocked: !!cleanupToast.value || found.value.length > 0 }),
        h(SyncToast, {
          raised: !!cleanupToast.value || found.value.length > 0 || anyReconcileFinished.value
        })
      ]
    }
  })

  beforeEach(() => {
    cleanupToast.value = null
    found.value = []
  })

  it('App.vue mounts it in the bottom slot, behind cleanup, found and newer-copy (#789), and raises SyncToast for it', () => {
    const app = readFileSync(APP_VUE, 'utf8').replace(/\s+/g, ' ')
    expect(app).toContain(
      '<ReconcileToast :blocked="!!cleanupToast || foundLibraries.length > 0 || newerReplicas.length > 0" />'
    )
    expect(app).toContain(
      '<SyncToast :raised=" !!cleanupToast || foundLibraries.length > 0 || newerReplicas.length > 0 || anyReconcileFinished " />'
    )
  })

  it('waits behind a cleanup toast or a found library, and shows once both are gone', async () => {
    finished({ sent: 3, notSent: 0, chooseAgain: 0 })
    const w = mount(Host)
    cleanupToast.value = { animeId: 1 }
    await flushPromises()
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(false)
    cleanupToast.value = null
    found.value = [{ libraryId: 'x' }]
    await flushPromises()
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(false)
    found.value = []
    await flushPromises()
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(true)
  })

  it('SyncToast is raised while the summary shows, and not without it', async () => {
    const sync = useSyncStore()
    sync.toast = { libraryIds: [], applied: 0, conflicts: false, manual: true }
    const w = mount(Host)
    await flushPromises()
    expect(w.find('[data-testid="sync-toast"]').classes()).not.toContain('raised')
    finished({ sent: 3, notSent: 0, chooseAgain: 0 })
    await flushPromises()
    expect(w.find('[data-testid="reconcile-toast"]').exists()).toBe(true)
    expect(w.find('[data-testid="sync-toast"]').classes()).toContain('raised')
  })
})
