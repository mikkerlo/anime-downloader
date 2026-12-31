// Play from drive (#578): one episode of an attached Shared Library in the
// player. Resolution goes through `player:find-local-file` with the anime id,
// so a local copy still wins and the drive file is `realpath`-checked in main
// at the moment of playing. The player's episode list is the drive's, so next
// / previous resolve on the drive the same way.

import { fileTitleOf } from '@shared/anime-title'
import { isInAppPlayer } from '../lib/player-engine'
import { usePlayerStore } from '../stores/player'
import { usePlayerEngineStore } from '../stores/player-engine'
import { useSharedLibrariesStore } from '../stores/shared-libraries'

function translationsOf(ep: AttachedTitleEpisode): {
  id: number
  label: string
  type: string
  height: number
}[] {
  return ep.items.map((i) => ({
    id: i.translationId,
    label: i.author,
    type: i.translationType,
    height: i.quality
  }))
}

/**
 * Why Play couldn't open the episode. `systemOpenFailed` is set when the system
 * player didn't take the file (#788), so the page offers the built-in player.
 */
export type PlayFromDriveFailure = { message: string; systemOpenFailed?: true }

export function usePlayFromDrive(): {
  play: (
    libraryId: string,
    animeId: number,
    target: { episodeInt: string; translationId: number },
    detail?: AttachedTitleDetail | null,
    opts?: { builtin?: boolean }
  ) => Promise<PlayFromDriveFailure | null>
} {
  const playerStore = usePlayerStore()
  const shared = useSharedLibrariesStore()
  const engine = usePlayerEngineStore()

  /**
   * Opens the player; returns why it couldn't, or null. `builtin` plays in the
   * built-in player this once, whatever `playerMode` says.
   */
  async function play(
    libraryId: string,
    animeId: number,
    target: { episodeInt: string; translationId: number },
    detail?: AttachedTitleDetail | null,
    opts: { builtin?: boolean } = {}
  ): Promise<PlayFromDriveFailure | null> {
    const title = detail ?? (await window.api.sharedLibraryGetTitle(libraryId, animeId))
    if (!title) return { message: 'This title is no longer on the drive.' }
    const index = title.episodes.findIndex((e) => e.episodeInt === target.episodeInt)
    const ep = title.episodes[index]
    const item = ep?.items.find((i) => i.translationId === target.translationId)
    if (!ep || !item) return { message: 'This episode is no longer on the drive.' }
    if (item.container === 'mkv' && !engine.usesMpv && !(await shared.checkFfmpeg())) {
      return { message: shared.ffmpegMissingReason }
    }
    // The name on disk, as for this PC's own copy: Watch Together announces it
    // and a local copy is looked for under it (#860), so not smotret's `title`.
    const animeName = fileTitleOf(title.anime)
    const found = await window.api.playerFindLocalFile(
      animeName,
      ep.episodeInt,
      item.translationId,
      ep.episodeFull,
      animeId
    )
    if (!found) return { message: "This episode's file can't be opened from the drive." }
    const playerMode = opts.builtin
      ? 'builtin'
      : ((await window.api.getSetting('playerMode')) as PlayerMode)
    if (!isInAppPlayer(playerMode)) {
      const result = await window.api.fileOpenInSystemPlayer(found.filePath)
      if (result.ok) return null
      return result.kind === 'not-found'
        ? { message: result.message }
        : { message: result.message, systemOpenFailed: true }
    }
    playerStore.openPlayer({
      filePath: found.filePath,
      streamUrl: '',
      subtitleContent: found.subtitleContent || '',
      animeName,
      names: title.anime.titles,
      episodeLabel: ep.episodeInt,
      availableStreams: [],
      translationId: item.translationId,
      translations: translationsOf(ep),
      downloadedTrIds: ep.items.map((i) => i.translationId),
      // `id` is the upstream episode id, which the drive doesn't carry. The
      // player fetches by it only for an episode handed no translations, and
      // every drive episode has at least one.
      allEpisodes: title.episodes.map((e) => ({
        id: 0,
        episodeInt: e.episodeInt,
        episodeFull: e.episodeFull,
        translations: translationsOf(e),
        downloadedTrIds: e.items.map((i) => i.translationId)
      })),
      episodeIndex: index,
      animeId,
      malId: title.meta?.malId ?? 0,
      ...(found.libraryId ? { attachedLibraryId: found.libraryId } : {})
    })
    return null
  }

  return { play }
}
