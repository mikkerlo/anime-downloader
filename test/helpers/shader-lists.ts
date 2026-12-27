import { shaderListName, UPSCALE_TARGETS } from '../../src/shared/anime4k'

/** Short lists in place of the real ones: `a1 a2` for HQ, `fast-a` and `light-a` below it. */
export function fakeShaderLists(): Record<string, string[]> {
  const lists: Record<string, string[]> = { off: [] }
  for (const letter of ['a', 'b', 'c'] as const)
    for (const upscaleTo of UPSCALE_TARGETS) {
      const name = (level: 'hq' | 'fast' | 'light'): string =>
        shaderListName(level, `mode-${letter}`, upscaleTo)
      lists[name('hq')] = letter === 'a' ? ['a1', 'a2'] : [`${letter}1`]
      lists[name('fast')] = [`fast-${letter}`]
      lists[name('light')] = [`light-${letter}`]
    }
  return lists
}
