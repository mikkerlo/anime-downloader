# API Endpoints (smotret-anime.app)

| Endpoint | Usage |
|----------|-------|
| `GET /api/series/?query=&fields=` | Search anime |
| `GET /api/series/{id}` | Anime details |
| `GET /api/episodes/{id}` | Episode + translations (single episode) |
| `GET /api/translations/?episodeId[]=…&fields=…` | Bulk translations for many episodes in one request |
| `GET /api/translations/embed/{id}?access_token=` | Stream URLs + subtitle info |
| `GET /translations/ass/{id}?download=1` | Subtitle file download |

The `/api` base comes from `smotretApiBase()` (`src/main/lib/api-bases.ts`); an unpackaged build can point it at a stub server with `ANIME_DL_SMOTRET_API_BASE` (#567). Every request goes through `fetchWithTimeout` (`src/main/lib/net.ts`).

**Host (#684).** smotret left `.ru` in November 2026: `smotret-anime.ru`, `smotretanime.ru` and `anime-365.ru` (`LEGACY_SMOTRET_HOSTS`) answer a poster URL with a 200 `text/html` "site moved" page. Every URL the app builds starts at `smotretOrigin()` (`https://smotret-anime.app`, the address the site gives for Russia; under an `ANIME_DL_SMOTRET_API_BASE` override it is that base minus a trailing `/api`, else its origin, so a stubbed run keeps the subtitle, mp4-fallback and legacy-redirect URLs on the stub); `.co` and `.org` are live mirrors and are never rewritten. The API echoes the request host in the poster URLs it returns (`posterUrlSmall` from `.app` is on `.app`), so fresh responses carry the new host. Absolute `.ru` URLs already in the store are not migrated; `rewriteLegacySmotretUrl(url)` moves them to the same path and query on `smotretOrigin()` where they are loaded: the renderer's requests in the session's offline gate (`lib/offline-request-gate.ts`, a `redirectURL` answer), `fetchPoster` before its fetch, and `queue.json` items in `DownloadManager.loadQueue`, since a resume refetches `item.url` and Node's fetch never passes the session.

**Posters.** `fetchPoster` returns the bytes only for an ok response whose `Content-Type` is `image/*` **and** whose bytes start with a JPEG, PNG, GIF or WebP signature (`isImageBytes`, `src/main/lib/image-signature.ts`); anything else is `null`, so `cachePosterImage` writes no file. At startup `animeCacheService.purgeNonImagePosters()` (after `cleanupStale()`) deletes any `poster-cache/<id>.jpg` that is not an image and clears that entry's `posterCached`, so the next detail load fetches it again.

**Scores (#772).** `/series/{id}` also carries `myAnimeListScore` (smotret's mirror of MyAnimeList's score) and `worldArtScore` (World Art's), both 0–10 with `-1` for unknown. `getAnime` requests no `fields=`, so both arrive in the `AnimeDetail` the app already stores in `animeCache` and reads offline; the detail hero's ratings row shows them (the MAL figure only when MyAnimeList's own details cache has none for the title).

**Announced titles (#781).** For a title smotret lists before its first episode (announced, upcoming, unreleased), `/series/{id}` answers 200 with no `episodes` key at all, not `[]` (live `/series/44015`, `test/fixtures/smotret/series-no-episodes.json`). `getAnime` defaults it with `json.data.episodes ??= []`, so `AnimeDetail.episodes` stays non-optional and every caller (the `get-anime` handler and its cache, Continue watching, the tracker-list poster lookup, the auto-downloader, Prepare for offline) sees an empty list: the auto-downloader records `'no-episode'`, and the detail page shows its "No episodes yet" note.

The embed API returns `stream[]` with direct CDN URLs (used for downloads) and `download[]` with site redirect URLs (not used, causes 403).

`SmotretApi.getEpisodesBatch(ids)` uses the bulk `/translations?episodeId[]=…` endpoint (chunked at 30 ids/request, `limit=5000`) to load an entire episode-list page in one round-trip instead of one `/episodes/{id}` call per episode — this is the cold-load fast path for the anime detail view (#155). Each translation carries a nested `episode` object, so the flat list is grouped back into `EpisodeDetail[]`. Episodes with no translations are absent from the response.
