/**
 * New top-level store keys a later slice of epic #688 adds, each with the
 * default it must hold in a Shikimori-only profile. The 6.0.21 goldens and the
 * `STORE_DEFAULTS` dump test accept exactly these keys beyond the frozen ones,
 * and only at these values. T0 adds none; T1 (#690) adds its tracker keys.
 * `recentlyViewed` is the local Recently viewed list (#771), outside the epic.
 * `smotretDomain` is the smotret-anime address (#801), outside the epic too.
 * `titleLanguage` is the language of titles' names (#859).
 * `anime4kQuality`, `anime4kUpscaleTo` and `anime4kLearned` are mpv's Anime4K (#853).
 */
export const GOLDEN_NEW_KEYS: Readonly<Record<string, unknown>> = {
  anilistCredentials: null,
  anilistUser: null,
  anilistSessionExpired: false,
  anilistUserRates: [],
  anilistUpdateQueue: [],
  anilistParkedQueues: {},
  anilistAnimeDetails: {},
  anilistIdMap: {},
  anilistFriends: [],
  anilistRecommendations: [],
  myanimelistCredentials: null,
  myanimelistUser: null,
  myanimelistSessionExpired: false,
  myanimelistUserRates: [],
  myanimelistUpdateQueue: [],
  myanimelistParkedQueues: {},
  myanimelistAnimeDetails: {},
  myanimelistClientConfig: null,
  myanimelistClientSecret: null,
  myanimelistRecommendations: [],
  trackerPrimary: null,
  trackerMirror: {},
  trackerFeatureSource: {},
  recentlyViewed: [],
  smotretDomain: 'app',
  anime4kQuality: 'auto',
  anime4kUpscaleTo: 'screen',
  anime4kLearned: {},
  lastPickedDir: '',
  titleLanguage: 'romaji'
}
