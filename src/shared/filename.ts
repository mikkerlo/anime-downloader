// The download folder / file naming rule shared by the main process and the
// renderer: both must derive the same name from a title, on every platform.

// Windows (NTFS), ext4 and APFS all cap one path component at 255. Windows
// counts UTF-16 units and the others UTF-8 bytes, and a byte count is never
// below a unit count, so one budget in bytes holds on all three.
const COMPONENT_LIMIT = 255
// What the file component carries besides the title: the longest episode suffix
// we expect (` - 999.99`), ` [` + `]`, and `.mp4.part` (the longest transient name).
const FILE_OVERHEAD = 9 + 3 + 9
// The author tag the title's budget leaves room for. A longer author is not cut.
const AUTHOR_ROOM = 40

/** The longest title kept whole, in UTF-8 bytes. */
export const TITLE_BYTE_BUDGET = COMPONENT_LIMIT - FILE_OVERHEAD - AUTHOR_ROOM

const HASH_LEN = 8
const EPISODE_SUFFIX = /^([\s\S]*?)( - \d+(?:\.\d+)?)?$/

/** 32-bit FNV-1a as 8 hex digits: pure, so the renderer can run it too. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(HASH_LEN, '0')
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length

/**
 * The name before 7.11.1: reserved characters replaced, whitespace collapsed,
 * nothing cut. A download written by an older version sits under this name.
 */
export function legacySanitizeFilename(name: string): string {
  return name
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * `legacySanitizeFilename`, then a title past `TITLE_BYTE_BUDGET` bytes is cut on
 * a code-point boundary and ends in `~` plus a hash of the whole title, so two
 * long titles with the same start stay apart. The decision is made from the
 * title alone: a trailing ` - NN` (or ` - NN.N`) episode suffix is kept whole,
 * so the folder (`T`) and every episode file (`T - NN`) share the same cut.
 */
export function sanitizeFilename(name: string): string {
  const clean = legacySanitizeFilename(name)
  const m = EPISODE_SUFFIX.exec(clean)!
  const head = m[1]
  const suffix = m[2] ?? ''
  if (byteLength(head) <= TITLE_BYTE_BUDGET) return clean
  let keep = ''
  let used = HASH_LEN + 1
  for (const ch of head) {
    used += byteLength(ch)
    if (used > TITLE_BYTE_BUDGET) break
    keep += ch
  }
  return `${keep.replace(/[\s.]+$/, '')}~${fnv1a(head)}${suffix}`
}

/**
 * The names a title's folder or file may carry on disk, current first: a
 * download from before 7.11.1 keeps its long name, so a lookup tries both.
 */
export function filenameAliases(name: string, sanitize: (n: string) => string): string[] {
  const names = [sanitize(name), legacySanitizeFilename(name)]
  return names[0] === names[1] ? [names[0]] : names
}

/**
 * Narrows a folder's scan (keyed by file-name prefix) to the requested
 * episodes, whichever name (current or pre-7.11.1) each prefix carries. Shared
 * so the main-side `check-episodes` and the renderer's rescan broadcast agree.
 * An episode with files under both prefixes keeps both.
 */
export function filterEpisodeBases<T>(
  fullResult: Record<string, T[]>,
  animeName: string,
  episodeInts: string[],
  sanitize: (n: string) => string
): Record<string, T[]> {
  const baseMap = new Map<string, string>()
  for (const epInt of episodeInts) {
    for (const base of filenameAliases(`${animeName} - ${epInt.padStart(2, '0')}`, sanitize)) {
      baseMap.set(base, epInt)
    }
  }
  const filtered: Record<string, T[]> = {}
  for (const [base, files] of Object.entries(fullResult)) {
    const epInt = baseMap.get(base)
    if (epInt) filtered[epInt] = [...(filtered[epInt] ?? []), ...files]
  }
  return filtered
}
