// Which stderr lines say ffmpeg didn't get its whole input (#582, #815).
import { describe, it, expect } from 'vitest'
import { INPUT_DAMAGE_LINE, INPUT_READ_ERROR, TLS_FAILURE } from '../../src/main/lib/ffmpeg-stderr'

const kind = (line: string): string =>
  INPUT_READ_ERROR.test(line) ? 'read error' : INPUT_DAMAGE_LINE.test(line) ? 'damage' : 'neither'

describe('ffmpeg stderr', () => {
  it.each([
    ['[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] stream 1, offset 0x254e7: partial file', 'damage'],
    ['[in#0/mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] corrupt input packet in stream 0', 'damage'],
    ['[in#0/mov,mp4 @ 0x1] Error during demuxing: Input/output error', 'read error'],
    ['Error retrieving a packet from demuxer: No such device', 'read error'],
    ['[in#0/mov,mp4 @ 0x1] Error during demuxing: Stale file handle', 'read error'],
    ['[in#0/mov,mp4 @ 0x1] Error during demuxing: Connection timed out', 'read error'],
    ['[in#0/mov,mp4 @ 0x1] Error during demuxing: Invalid data found', 'neither'],
    ['[h264 @ 0x1] Invalid NAL unit size (0 > 29).', 'neither'],
    ["Input #0, mov,mp4, from 'a partial file.mp4':", 'neither'],
    ['  Stream #0:0 -> #0:0 (copy)', 'neither']
  ])('%s: %s', (line, expected) => {
    expect(kind(line)).toBe(expected)
  })

  // The lines of our 9.1 build on Windows, from anime-dl-ffmpeg's tests/https.py.
  it.each([
    ['revoked', '[tls @ 0000022a53062800] Creating security context failed (0x80092010)'],
    ['expired', '[tls @ 0000021af7d23280] Creating security context failed (0x80090328)'],
    ['untrusted', '[tls @ 00000243787c3f00] Creating security context failed (0x80090325)'],
    ['wrong host', '[tls @ 000001cc05342800] SNI or certificate check failed']
  ])('a %s certificate is a TLS failure', (_name, line) => {
    const stderr = `${line}\nhttps://host/a.mp4: Unknown error occurred`
    expect(TLS_FAILURE.exec(stderr)?.[1]).toBe(line.slice(line.indexOf('] ') + 2))
  })

  it.each([
    '[https @ 0x1] HTTP error 403 Forbidden',
    '[tcp @ 0x1] Connection to tcp://host:443 failed: Connection timed out',
    'https://host/a.mp4: Unknown error occurred'
  ])('%s is not', (line) => {
    expect(TLS_FAILURE.test(line)).toBe(false)
  })
})
