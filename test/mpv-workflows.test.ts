// The Windows builds carry libmpv (#824), read from the workflows as text like
// test/ci-setup-workflow.test.ts. A release that forgot one step would ship an
// app whose mpv option can't work.
import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { join } from 'node:path'

const read = (...p: string[]): string =>
  fs.readFileSync(join(import.meta.dirname, '..', ...p), 'utf8')

describe.each(['check.yml'])('%s', (file) => {
  const steps = read('.github', 'workflows', file)
    .split('\n      - ')
    .map((s) => s.replace(/^\s*#.*$/gm, ''))
  const at = (marker: string): number => steps.findIndex((s) => s.includes(marker))

  it('fetches and builds before it packages, and checks the package after', () => {
    const order = ['npm run build:mpv', 'npx electron-builder', 'scripts/check-packaged-mpv.mjs']
    const found = order.map(at)
    expect(Math.min(...found)).toBeGreaterThan(0)
    expect(found).toEqual([...found].sort((a, b) => a - b))
    expect(steps[found[0]]).toContain('npm run fetch:mpv')
  })

  it('does it on Windows only, and checks every platform', () => {
    expect(steps[at('npm run build:mpv')]).toContain("if: matrix.platform == 'win'")
    expect(steps[at('scripts/check-packaged-mpv.mjs')]).not.toContain('if:')
  })
})

describe('a release', () => {
  it('has no libmpv in it until the app has its own build (#834)', () => {
    expect(read('.github', 'workflows', 'release.yml')).not.toContain('mpv')
  })
})

describe('a pull request’s downloadable build', () => {
  it('has no libmpv in it until the app has its own build (#834)', () => {
    const steps = read('.github', 'workflows', 'check.yml').split('\n      - ')
    const at = (marker: string): number => steps.findIndex((s) => s.includes(marker))
    const remove = at('Remove-Item -LiteralPath dist/extracted/resources/mpv/libmpv-2.dll')
    expect(remove).toBeGreaterThan(at('Expand-Archive'))
    expect(at('actions/upload-artifact')).toBeGreaterThan(remove)
    expect(steps[remove]).toContain("if: matrix.platform == 'win'")
  })
})

describe('the native tests', () => {
  it('run in the pull request build, on the software device', () => {
    const yml = read('.github', 'workflows', 'check.yml')
    const step = yml.split('\n      - ').find((s) => s.includes('cargo test'))!
    expect(step).toContain('MPV_TEST_ADAPTER: software')
    expect(step).toContain('clippy')
    expect(step).toContain('addon.test.mjs')
    expect(step).toContain('npm run test:mpv-player')
  })

  it('build with the Rust version the repository names', () => {
    expect(read('native', 'mpv', 'rust-toolchain.toml')).toMatch(/channel = "\d+\.\d+\.\d+"/)
    expect(read('native', 'mpv', '.cargo', 'config.toml')).toContain('+crt-static')
  })
})
