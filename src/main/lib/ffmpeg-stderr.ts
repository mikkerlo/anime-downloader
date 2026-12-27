// What ffmpeg says on stderr about an input it could not read to its end. It
// exits 0 in all of these cases.

/**
 * What ffmpeg logs when a read of its input fails mid-run (#582): it then
 * treats the error as the end of its input and exits 0. Measured with ffmpeg
 * 6.1 under an `EIO` / `ENODEV` / `ENXIO` read shim, copy and transcode alike.
 */
export const DEMUX_READ_ERROR =
  /Error (?:during demuxing|retrieving a packet from demuxer): (?:Input\/output error|No such device(?: or address)?|No such file or directory|Device or resource busy)/

/**
 * Any read of the input that failed, for a merge (#815): wider than
 * `DEMUX_READ_ERROR`, because network drives have more ways to go away. Only
 * unreadable data is left out, which is about the file.
 */
export const INPUT_READ_ERROR =
  /Error (?:during demuxing|retrieving a packet from demuxer): (?!Invalid data found)/

/**
 * The file itself is short or damaged (#815), unlike a read error, after which
 * the file can be intact. Measured with ffmpeg 6.1 and 8.0.1 on a cut `.mp4`.
 */
export const INPUT_DAMAGE_LINE = /: partial file$|corrupt input packet in stream \d+/

/**
 * A server whose certificate or TLS handshake was refused (#848). ffmpeg 9.1
 * checks certificates, and 6.1 didn't. Measured with our Windows build against
 * revoked, expired, untrusted and wrong-host certificates; the first match has
 * Windows' error code in it.
 */
export const TLS_FAILURE =
  /\[tls @ [^\]]*\] ((?:Creating security context failed|SNI or certificate check failed)[^\r\n]*)/
