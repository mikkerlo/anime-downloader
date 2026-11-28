// Local stand-ins for shikimori.one and smotret-anime (#587). The app is
// pointed at them through S1a (#567)'s `ANIME_DL_SHIKIMORI_ORIGIN` /
// `ANIME_DL_SMOTRET_API_BASE` seam (main only, unpackaged builds only), so no
// run touches the real network.
//
// Since #717 each is its own server on its own port (`e2e/helpers/stubs/`),
// shared with the blocking `e2e/` suite; this wrapper starts the two and keeps
// the shape this suite has always used: `calls` is the Shikimori log only.

import {
  startShikimoriStub,
  type StubAnime,
  type StubRate,
  type StubUser
} from '../../e2e/helpers/stubs/shikimori'
import { startSmotretStub } from '../../e2e/helpers/stubs/smotret'

export type { StubAnime, StubRate, StubUser }

export interface Stubs {
  /** For `ANIME_DL_SHIKIMORI_ORIGIN`. */
  readonly origin: string
  /** For `ANIME_DL_SMOTRET_API_BASE`. */
  readonly smotretBase: string
  /** `METHOD path` of every Shikimori request, in order. */
  readonly calls: string[]
  /** The server's current rate for a MAL id. */
  rate(malId: number): StubRate | undefined
  close(): Promise<void>
}

export async function startStubs(opts: {
  user: StubUser
  anime: StubAnime[]
  rates: Omit<StubRate, 'updated_at'>[]
  /** The rates' `updated_at`; each write moves it to the time of the write. */
  at: number
}): Promise<Stubs> {
  const shikimori = await startShikimoriStub(opts)
  const smotret = await startSmotretStub()
  return {
    origin: shikimori.origin,
    smotretBase: smotret.base,
    calls: shikimori.calls,
    rate: (malId) => shikimori.rate(malId),
    close: async () => {
      await Promise.all([shikimori.close(), smotret.close()])
    }
  }
}
