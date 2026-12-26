import type { MpvAdapter } from '../../../native/mpv/index'

/** `app.getGPUInfo('complete')`, as far as it is read here. */
interface GpuInfo {
  gpuDevice?: (Partial<Record<keyof MpvAdapter, unknown>> & { active?: boolean })[]
}

/** What Chromium reports as the vendor when ANGLE draws in software. */
const SOFTWARE_VENDOR = 0xffff

/**
 * The adapter Chromium draws with. mpv has to use the same one, or the page
 * can't import its textures. Electron reports the adapter's ids and not its LUID.
 */
export function chromiumAdapter(info: unknown): MpvAdapter | undefined {
  const active = (info as GpuInfo | null)?.gpuDevice?.find((d) => d.active)
  if (!active) return undefined
  const { vendorId, deviceId, subSysId, revision } = active
  if (typeof vendorId !== 'number' || typeof deviceId !== 'number') return undefined
  if (vendorId === SOFTWARE_VENDOR) return { software: true }
  return {
    vendorId,
    deviceId,
    subSysId: typeof subSysId === 'number' ? subSysId : 0,
    revision: typeof revision === 'number' ? revision : 0
  }
}

const ADAPTER_TIMEOUT_MS = 5_000

/** The adapter, or undefined when Electron can't name it or doesn't answer. */
export async function askAdapter(
  getAdapter: () => Promise<MpvAdapter | undefined>
): Promise<MpvAdapter | undefined> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ADAPTER_TIMEOUT_MS)
  })
  try {
    return await Promise.race([getAdapter(), late])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
