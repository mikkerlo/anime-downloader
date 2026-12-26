import * as path from 'path'

// mpv's options, all set before `mpv_initialize` (#825). They are listed even
// where they are the default: this list is what keeps mpv from reading the
// user's own mpv settings, taking keys, or opening anything but the one file.
//
// A name with `?` may be unknown to the library: our own build has no scripts,
// so it has no options to switch them off either.

const MPV_OPTIONS: readonly (readonly [string, string])[] = [
  // No configuration and no scripts.
  ['config', 'no'],
  ['use-filedir-conf', 'no'],
  ['?load-scripts', 'no'],
  ['?load-stats-overlay', 'no'],
  ['?load-console', 'no'],
  ['?load-auto-profiles', 'no'],
  ['?load-select', 'no'],
  ['?load-positioning', 'no'],
  ['?load-commands', 'no'],
  ['?load-context-menu', 'no'],
  ['?ytdl', 'no'],
  ['?osc', 'no'],
  // No input of its own.
  ['input-default-bindings', 'no'],
  ['input-vo-keyboard', 'no'],
  ['input-media-keys', 'no'],
  ['?media-controls', 'no'],
  ['?input-ipc-server', ''],
  ['terminal', 'no'],
  // No other files, and no network.
  ['access-references', 'no'],
  ['autoload-files', 'no'],
  ['ordered-chapters', 'no'],
  ['demuxer-lavf-o', 'protocol_whitelist=file'],
  // Nothing remembered: only the app moves the playhead.
  ['resume-playback', 'no'],
  ['save-position-on-quit', 'no'],
  // Playback.
  ['vo', 'libmpv'],
  ['force-window', 'no'],
  ['keep-open', 'yes'],
  ['pause', 'yes'],
  ['hwdec', 'auto-safe'],
  ['audio-client-name', 'Anime DL'],
  // Subtitles as their author styled them.
  ['sub-ass-override', 'no'],
  ['sub-font', 'Liberation Sans']
]

/** `dir` holds libmpv and, in `fonts`, the font for text whose own nobody has.
 *  With `config=no`, mpv looks for fonts in no place of its own. */
export function mpvOptions(dir: string, shaderCacheDir: string): [string, string][] {
  return [
    ...MPV_OPTIONS.map(([name, value]): [string, string] => [name, value]),
    ['sub-fonts-dir', path.join(dir, 'fonts')],
    ['gpu-shader-cache-dir', shaderCacheDir]
  ]
}
