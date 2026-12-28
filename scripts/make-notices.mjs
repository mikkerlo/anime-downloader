#!/usr/bin/env node
// Writes native/mpv/THIRD-PARTY-NOTICES.txt (#834): everything that is in the
// Windows package because of mpv, with version, source and licence text. Run it
// after a change of the library, a Rust crate, the font or the shaders.
//
//   npm run notices:mpv             writes the file (needs cargo)
//   npm run notices:mpv -- --check  fails when it is out of date
//
// The library's projects and texts come from its own release, the crates from
// `cargo metadata`: only what is linked in, not what runs during the build.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractZip } from '../src/main/lib/unzip.ts'
import { LIBMPV, download } from './fetch-libmpv.mjs'

const CRATE = join(import.meta.dirname, '..', 'native', 'mpv')
export const NOTICES = join(CRATE, 'THIRD-PARTY-NOTICES.txt')
const RULE = '#'.repeat(80)

const read = (file) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trimEnd()
const filesIn = (dir) =>
  readdirSync(dir, { recursive: true })
    .map((name) => join(dir, name))
    .filter((file) => statSync(file).isFile())
    .sort()

/** The crates linked into the module, by name. */
export function linkedCrates(metadata) {
  const packages = new Map(metadata.packages.map((p) => [p.id, p]))
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]))
  const seen = new Set()
  const visit = (id) => {
    for (const { pkg, dep_kinds } of nodes.get(id).deps) {
      const macro = packages.get(pkg).targets.some((t) => t.kind.includes('proc-macro'))
      if (seen.has(pkg) || macro || !dep_kinds.some((k) => k.kind === null)) continue
      seen.add(pkg)
      visit(pkg)
    }
  }
  visit(metadata.resolve.root)
  return [...seen].map((id) => packages.get(id)).sort((a, b) => a.name.localeCompare(b.name))
}

/** The crate's MIT text where it offers one, or else its only licence. */
function crateLicence(crate) {
  const dir = dirname(crate.manifest_path)
  const names = readdirSync(dir).filter((n) => /^(licen[cs]e|copying)/i.test(n))
  const name = names.find((n) => /mit/i.test(n)) ?? (names.length === 1 ? names[0] : undefined)
  if (name) return read(join(dir, name))
  // The packages of napi-rs come without the text.
  if (crate.name.startsWith('napi')) return read(join(CRATE, 'licences', 'napi-rs.txt'))
  throw new Error(`no licence text for ${crate.name}`)
}

/**
 * The crates inside the standard library on Windows: its `.rlib` files in the
 * toolchain, without those of `test` and `proc_macro`. `windows-link` is there
 * too, and among the module's own crates already.
 */
const STD_CRATES = ['cfg-if', 'hashbrown', 'rustc-demangle']

const plain = (html) =>
  [...html.matchAll(/(?:^|>)([^<]*)/g)]
    .map(([, text]) => text)
    .join('')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&(lt|gt|quot|amp);/g, (_, name) => ({ lt: '<', gt: '>', quot: '"', amp: '&' })[name])

/**
 * Rust's standard library is linked into the module too, and `cargo metadata`
 * doesn't know it. The toolchain's `COPYRIGHT-library.html` has the texts, also of
 * the many crates that only build or test it.
 */
export function standardLibrary(version, html, licences) {
  const [own, ...others] = html.split(/<h2 id="out-of-tree-dependencies">/)
  const intree = plain(own.slice(own.indexOf('<body>')))
  const crates = others
    .join('')
    .split('<h3>📦 ')
    .slice(1)
    .map((part) => {
      const [, name, number] = /^(.+?)-(\d[^<]*)<\/h3>/.exec(part)
      const texts = [
        ...part.matchAll(/<summary><code>(.*?)<\/code><\/summary>\s*<pre>([^]*?)<\/pre>/g)
      ]
      const mit = texts.find(([, file]) => /mit/i.test(file))
      return { name, number, text: mit && plain(mit[2]).trim() }
    })
  // More than one version can be listed, and the library has the newest.
  const linked = STD_CRATES.map((name) => {
    const crate = crates.findLast((c) => c.name === name)
    if (!crate?.text) throw new Error(`no licence text for ${name} of the standard library`)
    return crate
  })
  return [
    {
      name: 'Rust standard library',
      version,
      source: `https://github.com/rust-lang/rust/tree/${version}/library`,
      text: [
        intree
          .replace(/[ \t]+$/gm, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim(),
        ...licences
      ].join('\n\n')
    },
    ...linked.map((c) => ({
      name: c.name,
      version: c.number,
      source: `https://crates.io/crates/${c.name}/${c.number}`,
      text: c.text
    }))
  ]
}

function readStandardLibrary() {
  const version = /channel = "(.+)"/.exec(read(join(CRATE, 'rust-toolchain.toml')))[1]
  const root = execFileSync('rustc', ['--print', 'sysroot'], {
    cwd: CRATE,
    encoding: 'utf8'
  }).trim()
  const docs = join(root, 'share', 'doc', 'rust')
  return standardLibrary(
    version,
    read(join(docs, 'COPYRIGHT-library.html')),
    ['MIT', 'Apache-2.0', 'LLVM-exception', 'Unicode-3.0'].map(
      (name) => `--- ${name} ---\n\n${read(join(docs, 'licenses', `${name}.txt`))}`
    )
  )
}

/** Entries that share a text are listed above one copy of it. */
export function render(entries, intro) {
  const byText = new Map()
  for (const { text, ...entry } of entries) byText.set(text, [...(byText.get(text) ?? []), entry])
  const sections = [...byText].map(([text, list]) => {
    const heads = list.map(({ name, version, source }) => `${name} ${version}\n  ${source}`)
    return `${RULE}\n${heads.join('\n')}\n${RULE}\n\n${text}\n`
  })
  return `${intro.trim()}\n\n${sections.join('\n\n')}`
}

const INTRO = `
Third-party software in Anime DL's mpv player
(Windows only. Electron's own notices are LICENSES.chromium.html.)

libmpv-2.dll is mpv ${LIBMPV.version}, built for this app together with the projects below.
As a whole it is under the GNU Lesser General Public License, version 3. Both
texts that this licence consists of, LGPL-3.0 and GPL-3.0, are included under
"ffmpeg".

This software is based in part on the work of the Independent JPEG Group.

You may replace the file with another build of the same library, and the app
will use it. The complete source and the scripts that build it are here:
${LIBMPV.page}

The app also downloads and starts FFmpeg (ffmpeg.exe and ffprobe.exe), which are
separate programs under the GNU General Public License, version 3 or later. Their
licence texts are installed next to them, in the folder "ffmpeg" of the app's data.
The complete source and the scripts that build them are here:
https://github.com/mikkerlo/anime-dl-ffmpeg/releases
`

async function generate() {
  const work = mkdtempSync(join(tmpdir(), 'mpv-notices-'))
  try {
    writeFileSync(join(work, 'a.zip'), await download())
    await extractZip(join(work, 'a.zip'), join(work, 'x'))
    const { sources, toolchain } = JSON.parse(read(join(work, 'x', 'manifest.json')))
    const texts = (name) => {
      const dir = join(work, 'x', 'licences', name)
      return filesIn(dir)
        .map((f) => `--- ${f.slice(dir.length + 1).replaceAll('\\', '/')} ---\n\n${read(f)}`)
        .join('\n\n')
    }
    const crates = linkedCrates(
      JSON.parse(
        execFileSync(
          'cargo',
          [
            'metadata',
            '--locked',
            '--format-version=1',
            '--filter-platform=x86_64-pc-windows-msvc'
          ],
          { cwd: CRATE, encoding: 'utf8', maxBuffer: 1 << 28 }
        )
      )
    )
    return render(
      [
        ...sources.map((s) => ({
          name: s.name,
          // Some are pinned by a commit only.
          version: /\d/.test(s.version) ? s.version : s.commit.slice(0, 12),
          source: `${s.url} (${s.commit})`,
          text: texts(s.name)
        })),
        {
          name: 'LLVM and MinGW-w64 runtimes',
          version: `(${basename(toolchain.url).replace(/\.tar\..*$/, '')})`,
          source: toolchain.url,
          text: texts('toolchain')
        },
        {
          name: 'Anime4K',
          version: '4.0.1',
          source: 'https://github.com/bloc97/Anime4K',
          text: read(join(CRATE, 'licences', 'anime4k.txt'))
        },
        {
          name: 'Liberation Sans',
          version: '2.1.5',
          source: 'https://github.com/liberationfonts/liberation-fonts',
          text: read(join(CRATE, 'licences', 'liberation-sans.txt'))
        },
        ...readStandardLibrary(),
        ...crates.map((c) => ({
          name: c.name,
          version: c.version,
          source: `https://crates.io/crates/${c.name}/${c.version}`,
          text: crateLicence(c)
        }))
      ],
      INTRO
    )
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = await generate()
  if (!process.argv.includes('--check')) {
    writeFileSync(NOTICES, text)
    console.log(`[make-notices] ${NOTICES}`)
  } else if (read(NOTICES) !== text.trimEnd()) {
    console.error('[make-notices] out of date: run `npm run notices:mpv`')
    process.exitCode = 1
  } else console.log('[make-notices] up to date')
}
