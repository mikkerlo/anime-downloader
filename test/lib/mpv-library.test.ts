// Where the native module and libmpv are looked for, and what main checks before
// it starts the mpv process (#824).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  missingMpvFile,
  mpvFiles,
  type MpvFiles,
  type MpvLibraryEnv
} from '../../src/main/lib/mpv-library'

const env = (over: Partial<MpvLibraryEnv> = {}): MpvLibraryEnv => ({
  platform: 'win32',
  arch: 'x64',
  isPackaged: true,
  resourcesPath: '/app/resources',
  projectRoot: '/checkout',
  ...over
})

describe('mpvFiles', () => {
  it('reads the packaged files from next to the asar', () => {
    expect(mpvFiles(env())).toEqual({
      addon: path.join('/app/resources', 'mpv', 'anime-dl-mpv.node'),
      library: path.join('/app/resources', 'mpv', 'libmpv-2.dll'),
      notices: path.join('/app/resources', 'mpv', 'THIRD-PARTY-NOTICES.txt')
    })
  })

  it('reads the build output in a checkout', () => {
    const dir = path.join('/checkout', 'native', 'mpv', 'dist', 'win32-x64')
    expect(mpvFiles(env({ isPackaged: false }))?.library).toBe(path.join(dir, 'libmpv-2.dll'))
  })

  it.each([
    ['linux', 'x64'],
    ['darwin', 'arm64'],
    ['win32', 'arm64']
  ] as const)('has none on %s %s', (platform, arch) => {
    expect(mpvFiles(env({ platform, arch }))).toBeNull()
  })

  it('matches where electron-builder puts them', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, '../../package.json'), 'utf8')
    )
    const [entry] = pkg.build.win.extraResources
    const dev = mpvFiles(env({ isPackaged: false, projectRoot: '' }))!
    expect(entry.from).toBe(path.posix.join(...path.dirname(dev.library).split(path.sep)))
    expect(entry.to).toBe(path.basename(path.dirname(mpvFiles(env())!.library)))
    for (const file of Object.values(dev)) expect(entry.filter).toContain(path.basename(file))
    // Only Windows packages carry them.
    expect(pkg.build.extraResources).toBeUndefined()
    expect(pkg.build.mac.extraResources).toBeUndefined()
    expect(pkg.build.linux.extraResources).toBeUndefined()
  })
})

describe('missingMpvFile', () => {
  let dir: string
  let files: MpvFiles
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpv-library-'))
    files = {
      addon: path.join(dir, 'anime-dl-mpv.node'),
      library: path.join(dir, 'libmpv-2.dll'),
      notices: 'n.txt'
    }
    fs.writeFileSync(files.addon, 'x')
    fs.writeFileSync(files.library, 'a build the user put here')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('accepts any library that is there, whatever its size', () => {
    expect(missingMpvFile(files)).toBeNull()
  })

  it('names the file that is missing or empty', () => {
    fs.writeFileSync(files.addon, '')
    expect(missingMpvFile(files)).toBe('anime-dl-mpv.node is empty')
    fs.writeFileSync(files.addon, 'x')
    fs.rmSync(files.library)
    expect(missingMpvFile(files)).toMatch(/^libmpv-2\.dll is missing\./)
  })
})
