import type { SubtitleCache } from '../../src/main/services/subtitle-cache'

/** A subtitle cache for files without a subtitle track. */
export const noSubtitleCache: SubtitleCache = {
  peek: async () => undefined,
  hasSubtitleTrack: async () => false,
  ensure: async () => undefined,
  seed: async () => {},
  dispose: () => {}
}
