// The chosen player and what is known about mpv (#827). Read at app start, before
// a player can open: the engine is chosen in the player's setup.

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { canRunMpv, mpvProblem } from '../lib/player-engine'

export const usePlayerEngineStore = defineStore('player-engine', () => {
  const mode = ref<PlayerMode>('system')
  const mpvStatus = ref<MpvStatus>({ state: 'unsupported-platform' })

  /** Finished downloads and drive episodes play through mpv. */
  const usesMpv = computed(() => mode.value === 'mpv' && canRunMpv(mpvStatus.value))

  // What a test or an open found out, which main's cheap check can't see.
  let learned = false
  function setMpvStatus(status: MpvStatus): void {
    learned = true
    mpvStatus.value = status
  }

  /** Each half keeps its default or says 'failed' when it can't be read. */
  async function load(): Promise<void> {
    const getStatus = async (): Promise<MpvStatus> => window.api.mpvGetStatus(false)
    const [saved, status] = await Promise.all([
      window.api.getSetting('playerMode').catch(() => null),
      getStatus().catch((err): MpvStatus => ({ state: 'failed', reason: String(err) }))
    ])
    mode.value = (saved as PlayerMode | null) || 'system'
    if (!learned) mpvStatus.value = status ?? { state: 'unsupported-platform' }
  }

  let noticeTaken = false
  /** Why the chosen mpv can't play, the first time it is asked in this app start; else ''. */
  function takeNotice(): string {
    if (noticeTaken || mode.value !== 'mpv') return ''
    const problem = mpvProblem(mpvStatus.value)
    if (problem) noticeTaken = true
    return problem
  }

  return { mode, mpvStatus, usesMpv, load, setMpvStatus, takeNotice }
})
