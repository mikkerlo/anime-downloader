// The CPU half of local OP/ED detection: fingerprint comparison, pure and
// synchronous. It costs about half a second per episode pair, so the app only
// ever runs it on a worker thread (`skip-match.worker.ts`), never on main.

import { popcount32, type Fingerprint } from '../fingerprint'

export const MATCH_BIT_THRESHOLD = 6
export const MIN_RUN_SECONDS = 18
export const WINDOW_SECONDS = 6
export const SEARCH_REGION_SECONDS = 8 * 60
// Strict per-hash threshold used to tighten edges INWARD after the coarse
// window match. Chromaprint distances for the same audio are typically 0–3;
// 4 catches true matches while rejecting coincidental window-average matches.
export const REFINE_BIT_THRESHOLD = 4
// Number of consecutive strict-match hashes required to anchor a refined edge.
// Prevents single noisy hashes from defining the boundary.
export const REFINE_SUSTAIN_HASHES = 5

interface MatchRun {
  startA: number // hash index into A's slice
  startB: number // hash index into B's slice
  length: number // hash count
}

export interface FingerprintRegion {
  fingerprint: Fingerprint
  offsetHashes: number
  lengthHashes: number
  sourceOffsetSec: number
}

export interface RegionMatch {
  startSecA: number
  startSecB: number
  lengthSecA: number
  lengthSecB: number
}

// Slide a single fixed-length window over diagonal `d = a - b` to find the
// longest contiguous run where the average per-hash Hamming distance is below
// `threshold`. Returns the longest qualifying run (or null) within slices
// `a[aOffset .. aOffset+aLen)` and `b[bOffset .. bOffset+bLen)`.
function findBestMatch(
  a: Uint32Array,
  aOffset: number,
  aLen: number,
  b: Uint32Array,
  bOffset: number,
  bLen: number,
  windowHashes: number,
  minRunHashes: number,
  threshold: number
): MatchRun | null {
  if (aLen < windowHashes || bLen < windowHashes) return null

  let best: MatchRun | null = null
  const minD = -(bLen - windowHashes)
  const maxD = aLen - windowHashes

  for (let d = minD; d <= maxD; d++) {
    const startI = Math.max(0, d)
    const endI = Math.min(aLen, bLen + d)
    if (endI - startI < windowHashes) continue

    // Build initial window sum
    let sum = 0
    for (let k = 0; k < windowHashes; k++) {
      sum += popcount32(a[aOffset + startI + k] ^ b[bOffset + (startI + k - d)])
    }
    const allowedTotal = threshold * windowHashes

    let runStart = -1
    const tryExtend = (i: number, isMatch: boolean): void => {
      if (isMatch) {
        if (runStart < 0) runStart = i
      } else if (runStart >= 0) {
        const length = i - runStart + windowHashes - 1
        if (length >= minRunHashes && (!best || length > best.length)) {
          best = { startA: aOffset + runStart, startB: bOffset + runStart - d, length }
        }
        runStart = -1
      }
    }

    tryExtend(startI, sum <= allowedTotal)

    for (let i = startI + 1; i + windowHashes <= endI; i++) {
      // Slide window by 1
      sum -= popcount32(a[aOffset + i - 1] ^ b[bOffset + (i - 1 - d)])
      sum += popcount32(a[aOffset + i + windowHashes - 1] ^ b[bOffset + (i + windowHashes - 1 - d)])
      tryExtend(i, sum <= allowedTotal)
    }

    // Close trailing run
    if (runStart >= 0) {
      const length = endI - windowHashes - runStart + windowHashes
      if (length >= minRunHashes && (!best || length > best.length)) {
        best = { startA: aOffset + runStart, startB: bOffset + runStart - d, length }
      }
    }
  }

  return best
}

// Tighten boundaries of a coarse match INWARD only. The coarse window-average
// search may report edges up to one window earlier/later than the real OP/ED
// onset. We scan within the coarse range for the first/last position where
// `sustain` consecutive per-hash distances are all ≤ `threshold`, anchoring
// the refined start/end to genuine same-audio runs. Never extends outward.
function refineMatch(
  a: Uint32Array,
  b: Uint32Array,
  match: MatchRun,
  threshold: number,
  sustain: number
): MatchRun {
  const d = match.startA - match.startB
  const coarseEnd = match.startA + match.length

  const isSustainedGood = (i: number): boolean => {
    if (i + sustain > coarseEnd) return false
    if (i + sustain > a.length) return false
    if (i - d < 0 || i + sustain - d > b.length) return false
    for (let k = 0; k < sustain; k++) {
      if (popcount32(a[i + k] ^ b[i + k - d]) > threshold) return false
    }
    return true
  }

  let newStart = match.startA
  for (let i = match.startA; i + sustain <= coarseEnd; i++) {
    if (isSustainedGood(i)) {
      newStart = i
      break
    }
  }

  let newEnd = coarseEnd
  for (let i = coarseEnd - sustain; i >= newStart; i--) {
    if (isSustainedGood(i)) {
      newEnd = i + sustain
      break
    }
  }

  return {
    startA: newStart,
    startB: newStart - d,
    length: Math.max(0, newEnd - newStart)
  }
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2) return sorted[mid]
  return (sorted[mid - 1] + sorted[mid]) / 2
}

export interface SearchWindows {
  opOffsetHashes: number
  opLengthHashes: number
  edOffsetHashes: number
  edLengthHashes: number
}

// Where the OP and the ED pass are allowed to look inside one episode's
// fingerprint, in hash indices. #477: the two windows must be DISJOINT at
// every duration, because `findBestMatch` keeps a single longest run and
// nothing downstream distinguishes "the OP" from "the ED" — if both passes get
// the same slice they get the same run, and the longer of the two shared
// segments (usually the ED) is reported for both slots. That is strictly worse
// than reporting no OP: a null marker costs one manual skip, an OP marker
// aimed at the credits sends the viewer into the ending.
//
// `SEARCH_REGION_SECONDS` stays the upper bound, so from `2 ×
// SEARCH_REGION_SECONDS` (16 min) upwards the windows are exactly what they
// have always been — `[0, 480)` and `[duration - 480, duration)`. Below that
// the boundary is the episode midpoint instead, so a 300 s short searches
// `[0, 150)` / `[150, 300)` rather than `[0, 300)` / `[0, 300)`.
//
// No degenerate-length special case: a slice too short to hold
// `MIN_RUN_SECONDS` simply cannot produce a qualifying run, and one shorter
// than `windowHashes` is rejected by `findBestMatch` outright, so both slots
// fall out as `null` on their own.
export function computeSearchWindows(hashCount: number, hashesPerSec: number): SearchWindows {
  const capHashes = Math.round(hashesPerSec * SEARCH_REGION_SECONDS)
  const midpointHashes = Math.floor(hashCount / 2)
  const opLengthHashes = Math.max(0, Math.min(capHashes, midpointHashes))
  const edOffsetHashes = Math.min(hashCount, Math.max(midpointHashes, hashCount - capHashes))
  return {
    opOffsetHashes: 0,
    opLengthHashes,
    edOffsetHashes,
    edLengthHashes: Math.max(0, hashCount - edOffsetHashes)
  }
}

export function matchFingerprintRegions(
  a: FingerprintRegion,
  b: FingerprintRegion
): RegionMatch | null {
  if (a.lengthHashes <= 0 || b.lengthHashes <= 0) return null
  const minHashesPerSec = Math.min(a.fingerprint.hashesPerSec, b.fingerprint.hashesPerSec)
  const windowHashes = Math.max(8, Math.round(WINDOW_SECONDS * minHashesPerSec))
  const minRunHashes = Math.max(windowHashes + 1, Math.round(MIN_RUN_SECONDS * minHashesPerSec))
  const coarse = findBestMatch(
    a.fingerprint.hashes,
    a.offsetHashes,
    a.lengthHashes,
    b.fingerprint.hashes,
    b.offsetHashes,
    b.lengthHashes,
    windowHashes,
    minRunHashes,
    MATCH_BIT_THRESHOLD
  )
  if (!coarse) return null
  const refined = refineMatch(
    a.fingerprint.hashes,
    b.fingerprint.hashes,
    coarse,
    REFINE_BIT_THRESHOLD,
    REFINE_SUSTAIN_HASHES
  )
  return {
    startSecA: a.sourceOffsetSec + (refined.startA - a.offsetHashes) / a.fingerprint.hashesPerSec,
    startSecB: b.sourceOffsetSec + (refined.startB - b.offsetHashes) / b.fingerprint.hashesPerSec,
    lengthSecA: refined.length / a.fingerprint.hashesPerSec,
    lengthSecB: refined.length / b.fingerprint.hashesPerSec
  }
}

export interface PerEpisodeSamples {
  opStart: number[]
  opLength: number[]
  edStart: number[] // counted from start (not end) for consistency
  edLength: number[]
}

export interface ComparableEpisode {
  episodeInt: string
  fingerprint: Fingerprint
}

/** Compares every pair of episodes; the OP/ED samples per `episodeInt`. */
export function compareShow(
  loaded: ComparableEpisode[],
  onProgress?: (current: number, total: number) => void
): Record<string, PerEpisodeSamples> {
  const samples: Record<string, PerEpisodeSamples> = {}
  for (const ep of loaded) {
    samples[ep.episodeInt] = { opStart: [], opLength: [], edStart: [], edLength: [] }
  }

  const pairs: { i: number; j: number }[] = []
  for (let i = 0; i < loaded.length; i++) {
    for (let j = i + 1; j < loaded.length; j++) {
      pairs.push({ i, j })
    }
  }

  for (let p = 0; p < pairs.length; p++) {
    onProgress?.(p, pairs.length)

    const a = loaded[pairs[p].i]
    const b = loaded[pairs[p].j]
    // Window geometry is per episode, so one side of a pair can be in the
    // midpoint-clamped regime while the other is not (different encodes,
    // different outro lengths).
    const windowsA = computeSearchWindows(a.fingerprint.hashes.length, a.fingerprint.hashesPerSec)
    const windowsB = computeSearchWindows(b.fingerprint.hashes.length, b.fingerprint.hashesPerSec)

    // OP region: the first 8 minutes of each episode, or its first half when
    // the episode is shorter than 16 minutes.
    const opMatch = matchFingerprintRegions(
      {
        fingerprint: a.fingerprint,
        offsetHashes: windowsA.opOffsetHashes,
        lengthHashes: windowsA.opLengthHashes,
        sourceOffsetSec: windowsA.opOffsetHashes / a.fingerprint.hashesPerSec
      },
      {
        fingerprint: b.fingerprint,
        offsetHashes: windowsB.opOffsetHashes,
        lengthHashes: windowsB.opLengthHashes,
        sourceOffsetSec: windowsB.opOffsetHashes / b.fingerprint.hashesPerSec
      }
    )
    if (opMatch) {
      const sA = samples[a.episodeInt]
      const sB = samples[b.episodeInt]
      sA.opStart.push(opMatch.startSecA)
      sA.opLength.push(opMatch.lengthSecA)
      sB.opStart.push(opMatch.startSecB)
      sB.opLength.push(opMatch.lengthSecB)
    }

    // ED region: the last 8 minutes of each episode, or its second half when
    // the episode is shorter than 16 minutes.
    const edMatch = matchFingerprintRegions(
      {
        fingerprint: a.fingerprint,
        offsetHashes: windowsA.edOffsetHashes,
        lengthHashes: windowsA.edLengthHashes,
        sourceOffsetSec: windowsA.edOffsetHashes / a.fingerprint.hashesPerSec
      },
      {
        fingerprint: b.fingerprint,
        offsetHashes: windowsB.edOffsetHashes,
        lengthHashes: windowsB.edLengthHashes,
        sourceOffsetSec: windowsB.edOffsetHashes / b.fingerprint.hashesPerSec
      }
    )
    // No overlap check is needed here, and one would be dead code: the two
    // windows above are disjoint by construction (`computeSearchWindows`),
    // `findBestMatch` only searches inside the slice it is handed, and
    // `refineMatch` only moves edges inward. So an `opMatch` is always inside
    // the OP window and an `edMatch` always inside the ED window, and the OP
    // can no longer show through into the ED slot the way it did before #477.
    // The invariant is held by the window arithmetic and asserted in
    // `test/services/skip-detector-fingerprint.test.ts`.
    if (edMatch) {
      const sA = samples[a.episodeInt]
      const sB = samples[b.episodeInt]
      sA.edStart.push(edMatch.startSecA)
      sA.edLength.push(edMatch.lengthSecA)
      sB.edStart.push(edMatch.startSecB)
      sB.edLength.push(edMatch.lengthSecB)
    }
  }
  onProgress?.(pairs.length, pairs.length)
  return samples
}
