// @vitest-environment happy-dom
//
// `PlayerMedia` (#823): the type fact Built-in rests on, and the timing contract
// run on `HarnessVideo`, the model every two-peer Watch Together test uses. The
// same cases run on Chromium's real `<video>` in
// `e2e/player-media-contract.spec.ts`, so the model can't drift from it unseen.

import { describe, it, expect, expectTypeOf, beforeEach, afterEach, vi } from 'vitest'
import type { PlayerMedia, PlayerMediaEvent } from '../../../src/renderer/src/lib/player-media'
import { HarnessVideo } from '../../helpers/syncplay-two-peer'
import {
  PLAYER_MEDIA_CONTRACT,
  runPlayerMediaCase,
  type PlayerMediaRig
} from '../../helpers/player-media-contract'

describe('PlayerMedia', () => {
  it('is satisfied by a <video> element as it is', () => {
    expectTypeOf<HTMLVideoElement>().toExtend<PlayerMedia>()
    const video: PlayerMedia = document.createElement('video')
    expect(video.paused).toBe(true)
  })
})

/** What `HarnessVideo` fires; the rest it doesn't model. */
const HARNESS_EVENTS: PlayerMediaEvent[] = ['play', 'pause', 'seeked', 'loadedmetadata']

function harnessRig(): PlayerMediaRig {
  const el = new HarnessVideo({ duration: 30, autoplay: true, readyState: 0, bindGapMs: 200 })
  const target = new EventTarget()
  // The events carry `media` as their `currentTarget`, so listeners go on it.
  const media = Object.assign(target, {
    play: () => el.play(),
    pause: () => el.pause()
  })
  Object.defineProperties(media, {
    currentTime: { get: () => el.currentTime, set: (t: number) => (el.currentTime = t) },
    ...Object.fromEntries(
      (['duration', 'paused', 'seeking', 'readyState'] as const).map((k) => [
        k,
        { get: () => el[k] }
      ])
    )
  })
  return {
    media: media as unknown as PlayerMedia,
    events: HARNESS_EVENTS,
    load: (file) => el.reload(`harness://${file}`),
    advance: async (ms) => {
      for (let left = ms; left > 0; left -= 50) {
        await vi.advanceTimersByTimeAsync(50)
        for (const type of el.tick()) {
          media.dispatchEvent(new Event(type))
          // The fixture's own step: `HarnessVideo` stops at HAVE_METADATA.
          if (type === 'loadedmetadata') el.readyState = 4
        }
      }
    },
    dispose: () => {}
  }
}

// What the model leaves out, each with the reason. A case listed here has to
// fail, so an entry can't outlive the gap it describes.
const NOT_MODELLED: Record<string, string> = {
  'source change: duration is NaN at once and error is null, with no durationchange':
    'one fixed duration per element, and no error',
  'source change: emptied, timeupdate if the position was not 0, loadstart':
    'it fires none of the three',
  'play(): rejects when a pause or a source change interrupts it before there is data':
    'every play() resolves',
  'seek at HAVE_NOTHING: above 0, sought once metadata loads':
    'a write lands after `seekLandMs` whatever the readyState, so `seeked` can come early',
  'seek at HAVE_NOTHING: to 0 fires nothing': 'the same: every write lands with a `seeked`',
  'end of file: timeupdate, pause with ended already true, ended; play() starts over':
    'the playhead stops at the duration, but nothing ends'
}

describe('the PlayerMedia timing contract on HarnessVideo', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each(PLAYER_MEDIA_CONTRACT.map((c) => c.name))('%s', async (name) => {
    const run = runPlayerMediaCase(name, harnessRig)
    if (name in NOT_MODELLED) await expect(run).rejects.toThrow()
    else await run
  })

  it('names only real cases as not modelled', () => {
    const names = PLAYER_MEDIA_CONTRACT.map((c) => c.name)
    expect(Object.keys(NOT_MODELLED).filter((n) => !names.includes(n))).toEqual([])
  })
})
