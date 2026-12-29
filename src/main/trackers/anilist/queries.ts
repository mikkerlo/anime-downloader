// AniList's GraphQL documents (#703). Each one is pinned by a fixture under
// `test/fixtures/anilist/`. Every score is read as `score(format: POINT_100)`:
// the user's `scoreFormat` only gives the scale's precision. No document
// filters by `isAdult`: mapping and list reads must see adult titles, and only
// For You, Calendar and activity filter, client-side, by `displayAdultContent`.

/** `perPage` is capped at 50: a probe with `perPage: 200` came back clamped. */
export const PAGE_SIZE = 50
/** `perChunk` maxes out at 500. */
export const LIST_CHUNK_SIZE = 500

export const VIEWER = `query Viewer {
  Viewer {
    id
    name
    avatar { medium }
    options { displayAdultContent }
    mediaListOptions { scoreFormat }
  }
}`

/** What `getEntry` reads and `SaveMediaListEntry` returns: the same selection. */
export const ENTRY_SELECTION = 'id status score(format: POINT_100) progress repeat updatedAt'

const LIST_MEDIA = `media {
          id
          idMal
          title { romaji english }
          coverImage { large }
          format
          episodes
          status
          nextAiringEpisode { episode }
        }`

export const MEDIA_LIST_COLLECTION = `query MediaListCollection($userId: Int, $chunk: Int, $perChunk: Int, $status: MediaListStatus) {
  MediaListCollection(userId: $userId, type: ANIME, forceSingleCompletedList: true, perChunk: $perChunk, chunk: $chunk, status: $status) {
    hasNextChunk
    lists {
      isCustomList
      entries {
        id
        mediaId
        status
        score(format: POINT_100)
        progress
        repeat
        updatedAt
        ${LIST_MEDIA}
      }
    }
  }
}`

export const MEDIA_LIST = `query MediaList($userId: Int, $mediaId: Int) {
  MediaList(userId: $userId, mediaId: $mediaId) { ${ENTRY_SELECTION} }
}`

export const SAVE_MEDIA_LIST_ENTRY = `mutation SaveMediaListEntry($mediaId: Int, $status: MediaListStatus, $progress: Int, $scoreRaw: Int, $repeat: Int) {
  SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, scoreRaw: $scoreRaw, repeat: $repeat) { ${ENTRY_SELECTION} }
}`

export const DELETE_MEDIA_LIST_ENTRY = `mutation DeleteMediaListEntry($id: Int) {
  DeleteMediaListEntry(id: $id) { deleted }
}`

/** The id map's lookup: the selection stays `{ id idMal }` (the complexity limit). */
export const ID_MAP_LOOKUP = `query IdMap($ids: [Int]) {
  Page(page: 1, perPage: ${PAGE_SIZE}) {
    media(idMal_in: $ids, type: ANIME) { id idMal }
  }
}`

export const AIRING_LOOKUP = `query Airing($ids: [Int]) {
  Page(page: 1, perPage: ${PAGE_SIZE}) {
    media(idMal_in: $ids, type: ANIME) { id idMal episodes status nextAiringEpisode { episode } }
  }
}`

export const DETAILS_LOOKUP = `query Details($ids: [Int]) {
  Page(page: 1, perPage: ${PAGE_SIZE}) {
    media(idMal_in: $ids, type: ANIME) {
      id
      idMal
      description(asHtml: false)
      genres
      format
      episodes
      status
      nextAiringEpisode { episode }
      averageScore
    }
  }
}`

export const CALENDAR = `query Calendar($ids: [Int]) {
  Page(perPage: ${PAGE_SIZE}) {
    media(id_in: $ids, type: ANIME) {
      id
      idMal
      isAdult
      format
      title { romaji english }
      coverImage { large }
      nextAiringEpisode { episode airingAt }
    }
  }
}`

const RELATION_NODE = `id idMal type format startDate { year month day } title { romaji english } coverImage { large } siteUrl`

export const RELATIONS = `query Relations($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    relations { edges { relationType node { ${RELATION_NODE} } } }
  }
}`

export const RELATED_BATCH = `query RelatedBatch($ids: [Int]) {
  Page(perPage: ${PAGE_SIZE}) {
    media(id_in: $ids, type: ANIME) {
      id
      idMal
      format
      startDate { year month day }
      title { romaji english }
      coverImage { large }
      siteUrl
      relations { edges { relationType node { ${RELATION_NODE} } } }
    }
  }
}`

/** Recommendation nodes read per seed (#711): 8 seeds × 10 is at most 80 candidates. */
export const RECOMMENDATIONS_PER_SEED = 10
/** The airing pool's size, as Shikimori's `getOngoingRanked(30)` (#711). */
export const AIRING_POOL_SIZE = 30

// A candidate's fields (#711): genres and the score inline, so there is no
// enrichment read, and its own edges, so a sequel of a rated title can be
// dropped. `type` on the edge's node keeps a manga's MAL id (its own id space)
// from matching an anime's.
const RECOMMENDATION_MEDIA = `id idMal type title { romaji english } coverImage { large } format averageScore genres isAdult
      relations { edges { relationType node { idMal type } } }`

/**
 * For You's seed batch (#711): AniList media ids, each seed's own edges (the
 * franchise exclusion) and its top recommendations. Pinned by the
 * `recommendations` fixture; a complexity refusal splits the batch in two.
 */
export const RECOMMENDATIONS = `query Recommendations($ids: [Int]) {
  Page(perPage: ${PAGE_SIZE}) {
    media(id_in: $ids, type: ANIME) {
      id
      idMal
      relations { edges { relationType node { id idMal type } } }
      recommendations(sort: RATING_DESC, perPage: ${RECOMMENDATIONS_PER_SEED}) {
        nodes {
          mediaRecommendation {
            ${RECOMMENDATION_MEDIA}
          }
        }
      }
    }
  }
}`

/** For You's airing pool (#711): the most popular releasing titles. */
export const AIRING_POOL = `query AiringPool {
  Page(perPage: ${AIRING_POOL_SIZE}) {
    media(type: ANIME, status: RELEASING, sort: POPULARITY_DESC) {
      ${RECOMMENDATION_MEDIA}
    }
  }
}`

export const FRIENDS_RATES = `query FriendsRates($mediaId: Int, $page: Int) {
  Page(page: $page, perPage: ${PAGE_SIZE}) {
    pageInfo { hasNextPage }
    mediaList(mediaId: $mediaId, isFollowing: true) {
      user { id name avatar { medium } }
      status
      score(format: POINT_100)
      progress
      repeat
      updatedAt
    }
  }
}`

/**
 * The following list (#712). `Page.following` takes only `userId` and `sort`,
 * and `userId` is `Int!`: a nullable `$userId` is a 400 before the query runs.
 * `statistics.anime.meanScore` takes no `format`: it is on the 0–100 scale.
 */
export const FOLLOWING = `query Following($userId: Int!, $page: Int) {
  Page(page: $page, perPage: ${PAGE_SIZE}) {
    pageInfo { hasNextPage }
    following(userId: $userId, sort: [USERNAME]) {
      id
      name
      avatar { medium }
      statistics { anime { count meanScore } }
    }
  }
}`

/**
 * `userId_not` (#756) asks AniList to leave out the viewer's own rows, which
 * `isFollowing: true` alone still returns. Live AniList honours it next to
 * `isFollowing` (`docs/trackers.md` § Verify tasks settled, 2026-11-28).
 */
export const FRIENDS_ACTIVITY = `query FriendsActivity($page: Int, $userId: Int) {
  Page(page: $page, perPage: ${PAGE_SIZE}) {
    pageInfo { hasNextPage }
    activities(isFollowing: true, type_in: [ANIME_LIST], userId_not: $userId, sort: ID_DESC) {
      ... on ListActivity {
        id
        status
        progress
        createdAt
        user { id name avatar { medium } }
        media { id idMal isAdult title { romaji english } coverImage { large } }
      }
    }
  }
}`

/** The viewer's own list activity, newest first (#864). */
export const USER_ACTIVITY = `query UserActivity($page: Int, $userId: Int) {
  Page(page: $page, perPage: ${PAGE_SIZE}) {
    pageInfo { hasNextPage }
    activities(userId: $userId, type: ANIME_LIST, sort: ID_DESC) {
      ... on ListActivity {
        id
        status
        progress
        createdAt
        media { id idMal isAdult title { romaji english } coverImage { large } }
      }
    }
  }
}`
