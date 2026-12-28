// Which ffmpeg and ffprobe each platform gets (#848). It changes only with an app
// release, so the pinned hashes are all the proof a download needs.

export type FfmpegProgram = 'ffmpeg' | 'ffprobe'

export interface FfmpegDownload {
  url: string
  /** SHA-256 of the zip, checked before anything is extracted. */
  archive: string
  /** SHA-256 of the program in it. It also tells what an install without a record is. */
  program: string
}

export interface FfmpegBuild {
  /** An installed build with another tag or other programs is replaced, also by an older one. */
  tag: string
  downloads: Record<FfmpegProgram, FfmpegDownload>
  /**
   * SHA-256 of the programs that the app installed here before it kept records.
   * Others were put there by hand, for example for a graphics card encoder on
   * Linux, and are left alone.
   */
  earlier?: readonly Record<FfmpegProgram, string>[]
}

const FFBINARIES = 'https://github.com/ffbinaries/ffbinaries-prebuilt/releases/download/v6.1'
const OWN = 'https://github.com/mikkerlo/anime-dl-ffmpeg/releases/download/v9.1-1'

type Hashes = [archive: string, program: string]

function ffbinaries(slug: string, hashes: Record<FfmpegProgram, Hashes>): FfmpegBuild {
  const download = (name: FfmpegProgram): FfmpegDownload => ({
    url: `${FFBINARIES}/${name}-6.1-${slug}.zip`,
    archive: hashes[name][0],
    program: hashes[name][1]
  })
  return {
    tag: `ffbinaries-6.1-${slug}`,
    downloads: { ffmpeg: download('ffmpeg'), ffprobe: download('ffprobe') }
  }
}

export const FFMPEG_BUILDS: Record<string, FfmpegBuild> = {
  // Our own build (GPL-3.0-or-later): https://github.com/mikkerlo/anime-dl-ffmpeg
  'win-64': {
    tag: 'anime-dl-ffmpeg-9.1-1-win-x64',
    downloads: {
      ffmpeg: {
        url: `${OWN}/ffmpeg-9.1-1-win-x64.zip`,
        archive: '3ad1abf397bf1278167c5e6de9382925a7fcc65e8be0d9b81fd081877797b23a',
        program: '65e80e902ace9fe33edc4634c62481138326966cc2720f5f9a2d393b25af68fc'
      },
      ffprobe: {
        url: `${OWN}/ffprobe-9.1-1-win-x64.zip`,
        archive: 'a6c2c2952e8752ed7f273bb01de521ffc32cda304613c5920e6204f78901555e',
        program: 'fbf880e84592ba79b425a612cf535356c5544934378b980a1147d659ac2d4e03'
      }
    },
    // ffbinaries 6.1, which the app installed up to 7.13.1.
    earlier: [
      {
        ffmpeg: 'ba242553f0ff60ad788069d5d376c1b4f7a2f3a3566416e0ed950ca7920da5fa',
        ffprobe: 'ae5db42a4b7d7fa719a325082e447adb5df674a69935117eb9dff2292a1f23ec'
      }
    ]
  },
  'macos-64': ffbinaries('macos-64', {
    ffmpeg: [
      'ffcd56ce5ef50c4d36d675b0ee80674f5a0869f94746460ff5d058a33cbd3128',
      'ca8945e5eef946a246d29c943b21f10db345a2ef050dd7ea1c77f877277dc2fa'
    ],
    ffprobe: [
      '878ab8787ca6c48a11cb668c01d544be4c1bf655637d719cdf3b3179841545f2',
      '82f8b544e9924aed20f691f4b1b1ad0ba7e31d2a2e856ac29a1b6a31537e7f1f'
    ]
  }),
  'linux-64': ffbinaries('linux-64', {
    ffmpeg: [
      '8bb4a27f5fd02f3dd9a5e75c9eddf6ace1d50a08929ee0d20bbf17eb467fb711',
      'a0082b064cc83f5606554fa2cc5b07194ade90f6669b1fcfd6499b29861ca403'
    ],
    ffprobe: [
      'cb690c360042b51d9e901db2b0185c585330c1067b5c5edf0b6a5e26e0375e2a',
      'c2b0313686684e48f5dedbe29e510d56e70dead57a5e4219d32c6db32455c32a'
    ]
  }),
  'linux-32': ffbinaries('linux-32', {
    ffmpeg: [
      'b5f9a9cc0c759b890a5f7dd87d902509e426508ff80fbbaa1d13f740b6e822b0',
      'fcf32e59d732da38f44d3c7c2a67a89d695c1e43efa95d5bef87834910277609'
    ],
    ffprobe: [
      '93147de02c25a184b29882e03fdebe2d2f70736421c095fb96f09f00dc064a49',
      '920d9a3dd3f2d6f744663b22000fd03207d75efda735da25af580c787fd0825a'
    ]
  }),
  'linux-arm-64': ffbinaries('linux-arm-64', {
    ffmpeg: [
      '0e3a60df317df0bbfbe25e8b777864b5407d166e5b5ac692fb1e477568a4c886',
      '593df241f0e9f472e3e3fd2cbe12186b2509dceef82f02aa99e0053acec5dbd2'
    ],
    ffprobe: [
      'c99358a90d93ada454e2f4dd26cd25718d36b4032b0ad5539425eac6e66349d8',
      '013c6ce924d689205e11d726a9e6d6924d5251bf2ea4d56256a9630d1a0522df'
    ]
  }),
  'linux-armhf-32': ffbinaries('linux-armhf-32', {
    ffmpeg: [
      '8766d3d118e589750dd35fdece8cb0e9b66deb22ff8dc35d4377915f73124dd5',
      'f3734dfaf681c107a58cdc8ff675c0d31c155dc5c4d46f92699165fefacfd771'
    ],
    ffprobe: [
      '5445d7b9a5b4c9032f48a764c06838fa3568a7019bd5746c84d5c980c277bffd',
      '7f4b95ac0fcb91ad86d1ee6eea801db8e5637686c5c87200a99251e6dd8d19cf'
    ]
  })
}
