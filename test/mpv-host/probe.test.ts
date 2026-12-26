import { describe, expect, it, vi } from 'vitest'
import type * as Addon from '../../native/mpv/index'
import { chromiumAdapter } from '../../src/main/mpv-host/adapter'
import { probe } from '../../src/main/mpv-host/probe'

const request = {
  type: 'probe' as const,
  files: { addon: 'C:\\a.node', library: 'C:\\l.dll', notices: 'n.txt' },
  adapter: { software: true }
}

describe('probe', () => {
  it('loads the module, reads the versions and draws on the given adapter', () => {
    const addon = {
      versions: vi.fn(() => ({ mpv: 'mpv v0.42.0', ffmpeg: 'N-1', configuration: '-Dgpl=false' })),
      selfTest: vi.fn(() => ({ adapter: 'WARP', software: true, frames: 5, colors: 99 }))
    }
    const load = vi.fn(() => addon as unknown as typeof Addon)
    expect(probe(request, load)).toEqual({
      type: 'probed',
      mpv: 'mpv v0.42.0',
      ffmpeg: 'N-1',
      adapter: 'WARP',
      software: true
    })
    expect(load).toHaveBeenCalledWith('C:\\a.node')
    expect(addon.selfTest).toHaveBeenCalledWith('C:\\l.dll', { software: true })
  })

  it('turns any failure into a reason', () => {
    const load = (): never => {
      throw new Error('The specified module could not be found.')
    }
    expect(probe(request, load)).toEqual({
      type: 'failed',
      reason: 'The specified module could not be found.'
    })
  })
})

describe('chromiumAdapter', () => {
  const nvidia = { vendorId: 4318, deviceId: 11141, subSysId: 392239578, revision: 161 }

  it('takes the active adapter’s ids', () => {
    const info = {
      gpuDevice: [
        { active: false, vendorId: 4098, deviceId: 5056, subSysId: 1, revision: 201 },
        { active: true, ...nvidia }
      ]
    }
    expect(chromiumAdapter(info)).toEqual(nvidia)
  })

  it('asks for the software device when Chromium draws on it', () => {
    expect(
      chromiumAdapter({ gpuDevice: [{ active: true, vendorId: 65535, deviceId: 65535 }] })
    ).toEqual({ software: true })
  })

  it('knows nothing without an active adapter', () => {
    expect(chromiumAdapter({ gpuDevice: [{ active: false, ...nvidia }] })).toBeUndefined()
    expect(chromiumAdapter({})).toBeUndefined()
    expect(chromiumAdapter(null)).toBeUndefined()
  })
})
