// No string becomes DOM in the renderer (#868). Tracker markup is parsed in
// main (`src/main/trackers/history-actions.ts`) into typed actions, so nothing
// under `src/renderer/src` needs an HTML parser. A source scan, in the node
// env. The vendored libass under `src/renderer/public` is outside it.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { relative, resolve, sep } from 'path'

const ROOT = resolve(__dirname, '../..')
const RENDERER_SRC = resolve(ROOT, 'src/renderer/src')
const SCANNED = /\.(?:vue|ts)$/
const SINK =
  /\b(?:innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|srcdoc|setHTMLUnsafe|parseHTMLUnsafe)\b|\bv-html\b|\bdocument\.write/
// Measured 149 at #868; a floor under it, so a walk that comes back short reds.
const MIN_FILES = 100

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) return walk(full)
    return SCANNED.test(entry.name) ? [full] : []
  })
}

const files = walk(RENDERER_SRC).map((f) => relative(ROOT, f).split(sep).join('/'))

describe('no HTML sinks in the renderer (#868)', () => {
  it('scans the .vue and .ts files under src/renderer/src, the Friends feed among them', () => {
    expect(files).toContain('src/renderer/src/components/views/FriendsActivityView.vue')
    expect(files.length).toBeGreaterThan(MIN_FILES)
  })

  it('no file parses a string as HTML', () => {
    const hits = files.flatMap((file) =>
      readFileSync(resolve(ROOT, file), 'utf8')
        .split('\n')
        .flatMap((line, i) => (SINK.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []))
    )
    expect(
      hits,
      'parse tracker markup in main (`trackers/history-actions.ts`) and send typed data'
    ).toEqual([])
  })
})
