/**
 * Resolves once no `fs/promises` call is pending and nothing started another
 * one: code that goes from one disk call to the next has then come to rest,
 * however slow the disk is. Needs real timers.
 */
export async function settleDisk(ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  for (let idle = 0; idle < 3; ) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the disk calls to end')
    await new Promise((r) => setTimeout(r, 0))
    idle = process.getActiveResourcesInfo().includes('FSReqPromise') ? 0 : idle + 1
  }
}
