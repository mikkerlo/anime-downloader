import * as fs from 'fs'
import * as path from 'path'

export interface MpvFiles {
  /** The native module, `native/mpv`. */
  addon: string
  library: string
  /** The licences of everything beside it (#834). */
  notices: string
}

export interface MpvLibraryEnv {
  platform: NodeJS.Platform
  arch: string
  isPackaged: boolean
  /** `process.resourcesPath`: `extraResources` puts the files there. */
  resourcesPath: string
  /** The checkout, where `npm run build:mpv` and `npm run fetch:mpv` put them. */
  projectRoot: string
}

/** Null where the app has no libmpv: everywhere but Windows x64. */
export function mpvFiles(env: MpvLibraryEnv): MpvFiles | null {
  if (env.platform !== 'win32' || env.arch !== 'x64') return null
  const dir = env.isPackaged
    ? path.join(env.resourcesPath, 'mpv')
    : path.join(env.projectRoot, 'native', 'mpv', 'dist', 'win32-x64')
  return {
    addon: path.join(dir, 'anime-dl-mpv.node'),
    library: path.join(dir, 'libmpv-2.dll'),
    notices: path.join(dir, 'THIRD-PARTY-NOTICES.txt')
  }
}

/** Neither file is there: this build was made without mpv, and nothing removed it. */
export function hasNoMpvFiles(files: MpvFiles): boolean {
  return !fs.existsSync(files.addon) && !fs.existsSync(files.library)
}

/**
 * Why the files can't be used, or null when both are there. It loads nothing,
 * so it is safe in main. The library's size isn't compared with the shipped one:
 * the LGPL lets the user put another build in its place.
 */
export function missingMpvFile(files: MpvFiles): string | null {
  for (const file of [files.addon, files.library]) {
    const name = path.basename(file)
    try {
      if (fs.statSync(file).size === 0) return `${name} is empty`
    } catch {
      return `${name} is missing. Antivirus software may have removed it; reinstalling the app brings it back.`
    }
  }
  return null
}
