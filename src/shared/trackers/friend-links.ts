// A person's pages on a friends source (#712): the Friends page's "Message"
// (the profile) and "Compare" (the anime list), and the activity feed's
// friend link; and the user's own history page there (#864). The production sites, as `title-links.ts`'s are.
import { SHIKIMORI_ORIGIN } from '../shikimori'

export function friendProfileUrl(source: TrackerId, nickname: string): string {
  switch (source) {
    case 'shikimori':
      return `${SHIKIMORI_ORIGIN}/@${nickname}`
    case 'anilist':
      return `https://anilist.co/user/${nickname}`
    case 'mal':
      return `https://myanimelist.net/profile/${nickname}`
  }
}

export function friendListUrl(source: TrackerId, nickname: string): string {
  switch (source) {
    case 'shikimori':
      return `${SHIKIMORI_ORIGIN}/@${nickname}/list/anime`
    case 'anilist':
      return `https://anilist.co/user/${nickname}/animelist`
    case 'mal':
      return `https://myanimelist.net/animelist/${nickname}`
  }
}

/** Where the history older than the app reads is kept, or null (MyAnimeList has none). */
export function userHistoryUrl(source: TrackerId, nickname: string): string | null {
  switch (source) {
    case 'shikimori':
      // Without the profile URL's `@`: `/@name/history` is a 404.
      return `${SHIKIMORI_ORIGIN}/${encodeURIComponent(nickname)}/history`
    case 'anilist':
      return friendProfileUrl('anilist', nickname)
    case 'mal':
      return null
  }
}
