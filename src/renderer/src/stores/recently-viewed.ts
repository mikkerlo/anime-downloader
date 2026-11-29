import { defineStore } from 'pinia'
import { ref } from 'vue'

// The local Recently viewed list (#771). Home is `v-show` and stays mounted, so
// the list lives here: a record made from another view shows when you return.
// Main owns `recentlyViewed`, and every call answers with the normalized list,
// which is assigned as is. A failure is logged and never thrown to the caller.
export const useRecentlyViewedStore = defineStore('recently-viewed', () => {
  const entries = ref<RecentlyViewedEntry[]>([])
  const loaded = ref(false)
  let loadInFlight: Promise<void> | null = null
  // Bumped by each write's reply, so a list read that started before it can't
  // put the older list back.
  let writes = 0

  function assign(list: unknown): void {
    if (Array.isArray(list)) entries.value = list as RecentlyViewedEntry[]
  }

  function assignWrite(list: unknown): void {
    writes++
    assign(list)
  }

  function load(): Promise<void> {
    const startedAt = writes
    loadInFlight ??= Promise.resolve()
      .then(() => window.api.recentlyViewedList())
      .then((list) => {
        if (writes === startedAt) assign(list)
        loaded.value = true
      })
      .catch((err) => console.error('Failed to load Recently viewed:', err))
      .finally(() => {
        loadInFlight = null
      })
    return loadInFlight
  }

  async function record(anime: AnimeSearchResult, malId: number | null): Promise<void> {
    try {
      // Plain data: a reactive snapshot can't cross the structured clone.
      assignWrite(await window.api.recentlyViewedRecord(JSON.parse(JSON.stringify(anime)), malId))
    } catch (err) {
      console.error('Failed to record Recently viewed:', err)
    }
  }

  async function remove(animeId: number): Promise<void> {
    try {
      assignWrite(await window.api.recentlyViewedRemove(animeId))
    } catch (err) {
      console.error('Failed to remove from Recently viewed:', err)
    }
  }

  async function clear(): Promise<void> {
    try {
      assignWrite(await window.api.recentlyViewedClear())
    } catch (err) {
      console.error('Failed to clear Recently viewed:', err)
    }
  }

  return { entries, loaded, load, record, remove, clear }
})
