// Where a downloaded episode's video can be, in the order the player looks
// (`player:find-local-file`): per root (hot first, then cold), the
// author-tagged name in each container, then the legacy untagged name. Shared
// with Prepare for offline's integrity step (#592), so both find the same file.

import * as path from 'path'
import { legacySanitizeFilename } from '@shared/filename'
import { VIDEO_EXTS } from '@shared/episode-files'

export interface EpisodeVideoQuery {
  dirs: string[]
  animeName: string
  episodeInt: string
  author: string
  sanitizeFilename(name: string): string
}

export function episodeVideoCandidates(q: EpisodeVideoQuery): string[] {
  // The current name first, then the one a download from before 7.11.1 carries
  // (it differs only for a title long enough to be cut).
  const namers = [q.sanitizeFilename, legacySanitizeFilename]
  const out: string[] = []
  const seen = new Set<string>()
  const padded = q.episodeInt.padStart(2, '0')
  for (const dir of q.dirs) {
    for (const sanitize of namers) {
      const animeDir = path.join(dir, sanitize(q.animeName))
      const base = sanitize(`${q.animeName} - ${padded}`)
      const taggedBase = `${base} [${sanitize(q.author)}]`
      for (const stem of [taggedBase, base]) {
        for (const ext of VIDEO_EXTS) {
          const fp = path.join(animeDir, `${stem}${ext}`)
          if (!seen.has(fp)) {
            seen.add(fp)
            out.push(fp)
          }
        }
      }
    }
  }
  return out
}
