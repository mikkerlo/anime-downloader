// The Windows builds carry libmpv (#824), read from the workflows as text like
// test/ci-setup-workflow.test.ts. A release that forgot one step would ship an
// app whose mpv option can't work.
import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { join } from 'node:path'

const read = (...p: string[]): string =>
  fs.readFileSync(join(import.meta.dirname, '..', ...p), 'utf8')

describe.each(['check.yml', 'release.yml'])('%s', (file) => {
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

describe('the native tests', () => {
  it('run in the pull request build, on the software device', () => {
    const yml = read('.github', 'workflows', 'check.yml')
    const step = yml.split('\n      - ').find((s) => s.includes('cargo test'))!
    expect(step).toContain('MPV_TEST_ADAPTER: software')
    expect(step).toContain('clippy')
    expect(step).toContain('addon.test.mjs')
    expect(step).toContain('npm run test:mpv-player')
    expect(yml).toContain('npm run notices:mpv -- --check')
  })

  it('run for a change of any script that has a part in it', () => {
    const [code, mpv] = read('.github', 'workflows', 'check.yml')
      .split(/^ {12}(?:code|mpv):$/m)
      .slice(1)
    for (const filter of [code, mpv.split('\n\n')[0]]) {
      expect(filter).toContain("- 'scripts/*mpv.mjs'")
      expect(filter).toContain("- 'scripts/make-notices.mjs'")
    }
  })

  it('build with the Rust version the repository names', () => {
    expect(read('native', 'mpv', 'rust-toolchain.toml')).toMatch(/channel = "\d+\.\d+\.\d+"/)
    expect(read('native', 'mpv', '.cargo', 'config.toml')).toContain('+crt-static')
  })
})

describe('mpv-e2e.yml', () => {
  const yml = read('.github', 'workflows', 'mpv-e2e.yml')
  const steps = yml.split('\n      - ').slice(1)
  const pattern = new RegExp(/grep -E '(.+)' \|\| true/.exec(yml)![1])

  it('starts on every pull request, so that it always has a result', () => {
    expect(yml).toMatch(/pull_request:\n {2}workflow_dispatch:/)
    expect(yml).toMatch(/schedule:\n(?: {4}#.*\n)* {4}- cron: /)
    // Everything after the question asks for its answer.
    for (const step of steps.slice(2).filter((s) => !s.includes('if: failure()')))
      expect(step).toContain("if: steps.relevant.outputs.run == 'true'")
  })

  it('runs for a change of every file that uses mpv’s own', () => {
    const root = join(import.meta.dirname, '..')
    const uses =
      /from '[^']*(?:mpv-host|services\/mpv-player|mpv-media|use-mpv-engine|mpv-library|mpv-protocol|native\/mpv)[^']*'|MpvSurface\.vue'/
    const users = (fs.readdirSync(join(root, 'src'), { recursive: true }) as string[])
      .map((f) => `src/${f.replaceAll('\\', '/')}`)
      .filter((f) => /\.(ts|vue)$/.test(f) && uses.test(read(f)))
    expect(users.length).toBeGreaterThan(10)
    for (const file of users) expect(file).toMatch(pattern)
  })

  it('runs for another version of Electron', () => {
    const step = steps.find((s) => s.includes('id: relevant'))!
    expect(step).toContain(`git show "$1:package-lock.json"`)
    expect(step).toContain(`.packages['node_modules/electron'].version`)
    expect(step).toContain(`[ "$(electron "$BASE")" != "$(electron HEAD)" ]`)
  })

  it.each([
    'native/mpv/src/lib.rs',
    'e2e-mpv/mpv.spec.ts',
    'e2e/helpers/profile.ts',
    'src/main/ipc/mpv.ipc.ts',
    'src/main/lib/mpv-library.ts',
    'src/shared/types/mpv.d.ts',
    'src/renderer/src/composables/use-playback-error.ts',
    'scripts/fetch-libmpv.mjs',
    'src/main/mpv-host/session.ts',
    'src/main/services/mpv-player/options.ts',
    'src/preload/mpv.ts',
    'src/renderer/src/lib/mpv-media.ts',
    'src/renderer/src/lib/player-media.ts',
    'src/renderer/src/composables/use-mpv-engine.ts',
    'src/renderer/src/components/player/MpvSurface.vue',
    'src/renderer/src/components/views/PlayerView.vue'
  ])('runs for a change of %s, which exists', (file) => {
    expect(file).toMatch(pattern)
    expect(fs.existsSync(join(import.meta.dirname, '..', file))).toBe(true)
  })

  it.each(['README.md', 'docs/mpv.md', 'package.json', 'src/main/syncplay.ts'])(
    'does not for %s alone',
    (file) => expect(file).not.toMatch(pattern)
  )

  it('plays on the software device', () => {
    const step = steps.find((s) => s.includes('npm run test:e2e:mpv'))!
    expect(step).toContain('MPV_TEST_ADAPTER: software')
  })
})
