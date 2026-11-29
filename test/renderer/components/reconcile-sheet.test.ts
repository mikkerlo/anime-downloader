// @vitest-environment happy-dom
// The reconcile sheet (#708): category counts, per-row and bulk choices and
// the Apply count, the decisions it sends, the read and apply progress (an ETA
// only where `etaMs` is set), the per-tracker error line, the "skipped titles
// come back" copy, and "remove" only where the reviewed provider can delete.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises, enableAutoUnmount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ReconcileSheet from '../../../src/renderer/src/components/trackers/ReconcileSheet.vue'
import { useTrackersStore } from '../../../src/renderer/src/stores/trackers'
import { accountsState, trackersApi } from '../../helpers/trackers-api'

enableAutoUnmount(afterEach)

const rv = (over: Partial<TrackerRateValues> = {}): TrackerRateValues => ({
  episodes: 5,
  status: 'watching',
  score: 8,
  rewatches: 0,
  ...over
})

function row(
  malId: number | null,
  category: TrackerReconcileRow['category'],
  over: Partial<TrackerReconcileRow> = {}
): TrackerReconcileRow {
  return {
    key: malId === null ? 'unkeyed:0' : `mal:${malId}`,
    malId,
    category,
    title: `Title ${malId ?? 'E'}`,
    poster: null,
    primary: category === 'only-other' || malId === null ? null : rv(),
    other: category === 'only-primary' ? null : rv({ episodes: 3 }),
    fields: category === 'differs' ? ['episodes'] : [],
    ...over
  }
}

const ROWS: TrackerReconcileRow[] = [
  row(1, 'differs'),
  row(2, 'differs', { fields: ['score'], other: rv({ score: 6 }) }),
  row(3, 'only-primary'),
  row(4, 'only-primary'),
  row(5, 'only-primary'),
  row(6, 'only-other'),
  row(7, 'unmatched', { reason: 'not-on-anilist' }),
  row(null, 'unmatched', { reason: 'no-mal-id' }),
  row(8, 'pending-lookup', { error: 'fetch failed' })
]

function stateOf(over: Partial<TrackerReconcileState> = {}): TrackerReconcileState {
  return {
    trackerId: 'anilist',
    primary: 'shikimori',
    phase: 'ready',
    readError: null,
    canRemove: true,
    rows: ROWS,
    targets: [],
    ...over
  }
}

let state: TrackerReconcileState
let progress: ((e: TrackerReconcileProgressEvent) => void) | null
let api: Record<string, ReturnType<typeof vi.fn> | unknown>

beforeEach(() => {
  state = stateOf()
  progress = null
  const trackers = trackersApi({ accounts: accountsState(['shikimori', 'anilist']) })
  api = {
    ...trackers.api,
    onTrackerDetailsUpdated: () => () => {},
    trackerReconcileStart: vi.fn(async () => state),
    trackerReconcileGet: vi.fn(async () => state),
    trackerReconcileApply: vi.fn(async () => state),
    trackerReconcileCancel: vi.fn(async () => undefined),
    onTrackerReconcileProgress: (cb: (e: TrackerReconcileProgressEvent) => void) => {
      progress = cb
      return () => {}
    }
  }
  ;(window as unknown as { api: unknown }).api = api
  setActivePinia(createPinia())
})

async function open(): Promise<VueWrapper> {
  const store = useTrackersStore()
  await store.openReconcileSheet('anilist')
  const w = mount(ReconcileSheet, { props: { trackerId: 'anilist' }, attachTo: document.body })
  await flushPromises()
  return w
}

const tab = (w: VueWrapper, t: string) => w.find(`[data-tab="${t}"]`)
const countOf = (w: VueWrapper, t: string) => tab(w, t).find('[data-testid="tab-count"]').text()
const applyButton = (w: VueWrapper) => w.find('[data-action="apply"]')
const rowEl = (w: VueWrapper, key: string) => w.find(`[data-key="${key}"]`)

describe('the sheet', () => {
  it('shows the header and the category tabs with their counts', async () => {
    const w = await open()
    expect(w.find('[data-testid="reconcile-title"]').text()).toBe(
      'Review differences: AniList vs Shikimori (primary)'
    )
    expect(tab(w, 'differs').text()).toContain('Differs')
    expect(tab(w, 'only-primary').text()).toContain('Only on Shikimori')
    expect(tab(w, 'only-other').text()).toContain('Only on AniList')
    expect(tab(w, 'unmatched').text()).toContain('Can’t be matched')
    expect([
      countOf(w, 'differs'),
      countOf(w, 'only-primary'),
      countOf(w, 'only-other'),
      countOf(w, 'unmatched')
    ]).toEqual(['2', '3', '1', '3'])
  })

  it('highlights the differing fields on both sides', async () => {
    const w = await open()
    const cells = rowEl(w, 'mal:1').findAll('.value.diff')
    expect(cells.map((c) => c.attributes('data-field'))).toEqual(['episodes', 'episodes'])
    expect(cells.map((c) => c.text())).toEqual(['5 ep', '3 ep'])
  })

  it('per-row and bulk choices move the Apply count; Apply sends the decisions with the shown winner values', async () => {
    const w = await open()
    expect(applyButton(w).text()).toBe('Apply (0 writes)')
    expect(applyButton(w).attributes('disabled')).toBeDefined()
    await rowEl(w, 'mal:1').find('[data-choice="primary"]').setValue(true)
    expect(applyButton(w).text()).toBe('Apply (1 write)')
    await rowEl(w, 'mal:2').find('[data-choice="skip"]').setValue(true)
    expect(applyButton(w).text()).toBe('Apply (1 write)')

    await tab(w, 'only-primary').trigger('click')
    expect(w.find('[data-bulk="add-to-other"]').text()).toBe('Add all 3 to AniList')
    await w.find('[data-bulk="add-to-other"]').trigger('click')
    expect(applyButton(w).text()).toBe('Apply (4 writes)')

    await applyButton(w).trigger('click')
    await flushPromises()
    expect(api.trackerReconcileApply).toHaveBeenCalledWith('anilist', [
      {
        malId: 1,
        choice: 'primary',
        fields: ['episodes'],
        values: rv(),
        loser: rv({ episodes: 3 })
      },
      { malId: 3, choice: 'add-to-other', fields: [], values: rv(), loser: null },
      { malId: 4, choice: 'add-to-other', fields: [], values: rv(), loser: null },
      { malId: 5, choice: 'add-to-other', fields: [], values: rv(), loser: null }
    ])
  })

  it('a pick that no longer fits its row’s category after a re-read is not sent (#758)', async () => {
    const w = await open()
    await rowEl(w, 'mal:1').find('[data-choice="other"]').setValue(true)
    await rowEl(w, 'mal:2').find('[data-choice="primary"]').setValue(true)
    expect(applyButton(w).text()).toBe('Apply (2 writes)')
    // Retry re-read the list: title 1 is now only on Shikimori, and AniList's side is gone.
    // The re-read's rows arrive with start's answer (#773: a read event asks for none).
    state = stateOf({ rows: [row(1, 'only-primary'), ...ROWS.slice(1)] })
    progress!({ trackerId: 'anilist', phase: 'read', done: 0, total: 1, etaMs: null })
    await useTrackersStore().openReconcileSheet('anilist')
    await flushPromises()
    expect(applyButton(w).text()).toBe('Apply (1 write)')
    await applyButton(w).trigger('click')
    await flushPromises()
    expect(api.trackerReconcileApply).toHaveBeenCalledWith('anilist', [
      {
        malId: 2,
        choice: 'primary',
        fields: ['score'],
        values: rv(),
        loser: rv({ score: 6 })
      }
    ])
    expect(w.find('[data-testid="reconcile-apply-error"]').exists()).toBe(false)
  })

  it('the differs bulk bar: "<primary> wins for all N differences" and "Skip the rest"', async () => {
    const w = await open()
    expect(w.find('[data-bulk="primary"]').text()).toBe('Shikimori wins for all 2 differences')
    await rowEl(w, 'mal:2').find('[data-choice="other"]').setValue(true)
    await w.find('[data-bulk="skip"]').trigger('click')
    expect(applyButton(w).text()).toBe('Apply (1 write)')
    expect(
      (rowEl(w, 'mal:1').find('[data-choice="skip"]').element as HTMLInputElement).checked
    ).toBe(true)
  })

  it('"Remove from AniList" is a delete on that site, and the bulk case asks once', async () => {
    const w = await open()
    await tab(w, 'only-other').trigger('click')
    const remove = rowEl(w, 'mal:6').find('[data-choice="remove"]')
    expect(remove.exists()).toBe(true)
    expect(remove.element.parentElement!.textContent).toContain(
      'Remove from AniList (deletes it there)'
    )
    await w.find('[data-bulk="remove"]').trigger('click')
    expect(w.find('[data-testid="reconcile-confirm-remove"]').text()).toContain(
      'Remove 1 title from AniList?'
    )
    expect(applyButton(w).text()).toBe('Apply (0 writes)')
    await w.find('[data-action="confirm-remove"]').trigger('click')
    expect(applyButton(w).text()).toBe('Apply (1 write)')
  })

  it('hides "remove" for a provider without deleteEntry', async () => {
    state = stateOf({ trackerId: 'anilist', canRemove: false })
    const w = await open()
    await tab(w, 'only-other').trigger('click')
    expect(rowEl(w, 'mal:6').find('[data-choice="remove"]').exists()).toBe(false)
    expect(w.find('[data-bulk="remove"]').exists()).toBe(false)
    expect(rowEl(w, 'mal:6').find('[data-choice="add-to-primary"]').exists()).toBe(true)
  })

  it('greys the rows that can’t be matched, with their reasons, and offers no choice for them', async () => {
    const w = await open()
    await tab(w, 'unmatched').trigger('click')
    const reasons = w.findAll('[data-testid="reconcile-reason"]').map((r) => r.text())
    expect(reasons).toEqual([
      'Not on AniList',
      'No MyAnimeList id, so it can’t be matched',
      'Lookup failed: fetch failed'
    ])
    expect(w.findAll('.row.greyed')).toHaveLength(3)
    expect(w.find('.row.greyed input').exists()).toBe(false)
    expect(w.find('[data-action="retry-lookups"]').exists()).toBe(true)
  })

  it('says skipped titles come back next time', async () => {
    const w = await open()
    expect(w.find('[data-testid="reconcile-skip-note"]').text()).toContain(
      'Skipped titles show up again next time you review.'
    )
  })

  it('a row main put back to undecided shows its fresh values and drops its pick', async () => {
    const w = await open()
    await rowEl(w, 'mal:1').find('[data-choice="primary"]').setValue(true)
    state = stateOf({
      rows: [row(1, 'differs', { primary: rv({ episodes: 6 }), returned: true }), ...ROWS.slice(1)]
    })
    progress!({ trackerId: 'anilist', phase: 'apply', done: 0, total: 1, etaMs: null })
    await flushPromises()
    expect(rowEl(w, 'mal:1').find('[data-testid="reconcile-returned"]').exists()).toBe(true)
    expect(rowEl(w, 'mal:1').find('.value.diff').text()).toBe('6 ep')
    expect(applyButton(w).text()).toBe('Apply (0 writes)')
  })

  it('a winner AniList rewrote comes back with the drain’s message (#765)', async () => {
    const w = await open()
    const error = 'AniList changed episodes from 12 to 0 after the write'
    state = stateOf({
      rows: [row(1, 'differs', { returned: true, error }), ...ROWS.slice(1)]
    })
    progress!({ trackerId: 'anilist', phase: 'apply', done: 0, total: 1, etaMs: null })
    await flushPromises()
    expect(rowEl(w, 'mal:1').find('[data-testid="reconcile-row-error"]').text()).toBe(error)
    expect(rowEl(w, 'mal:1').find('[data-testid="reconcile-returned"]').exists()).toBe(true)
  })
})

describe('progress', () => {
  it('while reading: the read bar from the progress broadcast', async () => {
    let finish!: (s: TrackerReconcileState) => void
    ;(api.trackerReconcileStart as ReturnType<typeof vi.fn>).mockImplementation(
      () => new Promise((resolve) => (finish = resolve))
    )
    const store = useTrackersStore()
    void store.openReconcileSheet('anilist')
    const w = mount(ReconcileSheet, { props: { trackerId: 'anilist' }, attachTo: document.body })
    progress!({ trackerId: 'anilist', phase: 'read', done: 1, total: 3, etaMs: null })
    await flushPromises()
    expect(w.find('[data-testid="reconcile-reading"]').text()).toContain(
      'Reading your AniList list'
    )
    expect(w.find('[data-testid="reconcile-read-count"]').text()).toBe('1 of 3')
    finish(state)
    await flushPromises()
    expect(w.find('[data-testid="reconcile-reading"]').exists()).toBe(false)
  })

  it('an AniList target: "N of M sent · about X min left"; a Shikimori target: "N of M sent" alone; and a per-tracker error line', async () => {
    const w = await open()
    state = stateOf({
      targets: [
        {
          trackerId: 'anilist',
          sent: 2,
          failed: 0,
          total: 42,
          etaMs: 160_000,
          error: null,
          settled: false
        },
        {
          trackerId: 'shikimori',
          sent: 1,
          failed: 0,
          total: 3,
          etaMs: null,
          error: 'Shikimori rate limit — will retry',
          settled: false
        }
      ]
    })
    progress!({
      trackerId: 'anilist',
      phase: 'apply',
      done: 2,
      total: 42,
      etaMs: 160_000,
      target: 'anilist'
    })
    await flushPromises()
    expect(api.trackerReconcileGet).toHaveBeenCalledWith('anilist')
    expect(w.findAll('[data-testid="reconcile-sent"]').map((x) => x.text())).toEqual([
      'AniList: 2 of 42 sent · about 3 min left',
      'Shikimori: 1 of 3 sent'
    ])
    expect(w.findAll('[data-testid="reconcile-target-error"]').map((x) => x.text())).toEqual([
      'Shikimori: Shikimori rate limit — will retry'
    ])
  })

  it('a dropped item shows as not sent, never as all sent (#758)', async () => {
    const w = await open()
    state = stateOf({
      targets: [
        {
          trackerId: 'anilist',
          sent: 24,
          failed: 1,
          total: 25,
          etaMs: 0,
          error: null,
          settled: false
        }
      ]
    })
    progress!({ trackerId: 'anilist', phase: 'apply', done: 24, total: 25, etaMs: 0 })
    await flushPromises()
    expect(w.find('[data-testid="reconcile-sent"]').text()).toBe(
      'AniList: 24 of 25 sent · 1 not sent'
    )
  })
})

describe('Finish in background (#774)', () => {
  const sending = (over: Partial<TrackerReconcileTarget> = {}): TrackerReconcileTarget => ({
    trackerId: 'anilist',
    sent: 2,
    failed: 0,
    total: 42,
    etaMs: null,
    error: null,
    settled: false,
    ...over
  })
  const applied = (
    over: Partial<TrackerReconcileProgressEvent> = {}
  ): TrackerReconcileProgressEvent => ({
    trackerId: 'anilist',
    phase: 'apply',
    done: 2,
    total: 42,
    etaMs: null,
    target: 'anilist',
    failed: 0,
    queued: 25,
    ...over
  })
  const background = (w: VueWrapper) => w.find('[data-action="background"]')

  it('shows while a target isn’t final; it closes the sheet, cancels nothing and keeps the picks', async () => {
    state = stateOf({ targets: [sending()] })
    const w = await open()
    await rowEl(w, 'mal:1').find('[data-choice="other"]').setValue(true)
    expect(background(w).exists()).toBe(true)
    expect(background(w).text()).toBe('Finish in background')
    await background(w).trigger('click')
    const store = useTrackersStore()
    expect(store.reconcileOpenFor).toBeNull()
    expect(api.trackerReconcileCancel).not.toHaveBeenCalled()
    expect(store.reconcilePicks.anilist).toEqual({ 'mal:1': 'other' })
    expect(store.reconcileBackground).toEqual(['anilist'])
  })

  it('hides once every target is final, and the keep-open line goes with it', async () => {
    state = stateOf({ targets: [sending()] })
    const w = await open()
    expect(w.find('[data-testid="reconcile-keep-open"]').exists()).toBe(true)
    progress!(applied({ done: 42, queued: 0, final: true }))
    await flushPromises()
    expect(background(w).exists()).toBe(false)
    expect(w.find('[data-testid="reconcile-keep-open"]').exists()).toBe(false)
  })

  it('a review whose targets are all settled shows no button', async () => {
    state = stateOf({ targets: [sending({ sent: 42, settled: true })] })
    const w = await open()
    expect(background(w).exists()).toBe(false)
  })

  it('doesn’t count: sent + failed === total with no final still shows it', async () => {
    state = stateOf({ targets: [sending()] })
    const w = await open()
    progress!(applied({ done: 41, failed: 1, queued: 0 }))
    await flushPromises()
    expect(background(w).exists()).toBe(true)
  })

  it('the keep-open line sits under the targets', async () => {
    state = stateOf({ targets: [sending()] })
    const w = await open()
    const line = w.find('[data-testid="reconcile-keep-open"]')
    expect(line.text()).toBe(
      'You can keep using the app. Keep it open until this finishes: if you quit, titles not sent yet come back the next time you review differences.'
    )
    const target = w.find('[data-testid="reconcile-target"]').element
    expect(
      target.compareDocumentPosition(line.element) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
})

describe('closing and ending', () => {
  it('Close keeps the picks for the session; reopening resumes them', async () => {
    const w = await open()
    await rowEl(w, 'mal:1').find('[data-choice="other"]').setValue(true)
    await w.find('[data-action="close"]').trigger('click')
    const store = useTrackersStore()
    expect(store.reconcileOpenFor).toBeNull()
    expect(api.trackerReconcileCancel).not.toHaveBeenCalled()
    w.unmount()
    const again = await open()
    expect(
      (rowEl(again, 'mal:1').find('[data-choice="other"]').element as HTMLInputElement).checked
    ).toBe(true)
  })

  it('End review cancels in main and forgets the picks', async () => {
    const w = await open()
    await rowEl(w, 'mal:1').find('[data-choice="other"]').setValue(true)
    await w.find('[data-action="end"]').trigger('click')
    await flushPromises()
    expect(api.trackerReconcileCancel).toHaveBeenCalledWith('anilist')
    const store = useTrackersStore()
    expect(store.reconcilePicks.anilist).toBeUndefined()
    expect(store.reconcileOpenFor).toBeNull()
  })
})
