import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

/**
 * Put the modules of a package in `directory` that ships one file per source
 * file into a few shared ones, in place. Opening hundreds of files is most of
 * what loading such a package costs.
 *
 * `entries` are the subpaths others import, with `index` for the package
 * itself. One build makes them all, so they share their modules' state. Every
 * other file stays for whoever opens it by name. Packages in `inline` go in
 * with it, and all others are still imported.
 *
 * @returns how many of the package's files were combined
 */
export async function combinePackage(directory: string, entries: string[], inline: string[] = []): Promise<number> {
  const dist = realpathSync(join(directory, 'dist'))
  const combined = new Set<string>()
  const output = mkdtempSync(join(tmpdir(), 'combine-package-'))
  try {
    const built = await Bun.build({
      entrypoints: entries.map((entry) => {
        const path = [join(dist, `${entry}.js`), join(dist, entry, 'index.js')].find(existsSync)
        if (!path) throw new Error(`${directory} has no ${entry}.`)
        return path
      }),
      root: dist,
      outdir: output,
      target: 'bun',
      splitting: true,
      minify: { whitespace: true, syntax: true },
      naming: { entry: '[dir]/[name].[ext]', chunk: 'part-[hash].[ext]' },
      plugins: [{
        name: 'combine-package',
        setup(build) {
          build.onResolve({ filter: /^(?:@[a-z]|[a-z])[^:]*$/ }, ({ path }) => {
            const name = path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/')
            return inline.includes(name) ? undefined : { path, external: true }
          })
          build.onLoad({ filter: /\.js$/ }, ({ path }) => {
            const place = relative(dist, path)
            if (place.startsWith('..')) return undefined
            combined.add(path)
            return { contents: keepPlace(readFileSync(path, 'utf8'), place), loader: 'js' }
          })
        },
      }],
    })
    if (!built.success) throw new AggregateError(built.logs, `${directory} could not be combined.`)
    cpSync(output, dist, { recursive: true })
    return combined.size
  }
  finally { rmSync(output, { recursive: true, force: true }) }
}

/** Shared files are in `dist` itself, so a module from a folder in it says where it was. */
export function keepPlace(source: string, place: string): string {
  if (dirname(place) === '.') return source
  // A quoted `import.meta.url` is about the code of a page, not this module.
  return source
    .replace(/(?<![`\\])\bimport\.meta\.(?:dirname|dir)\b/g, `(import.meta.dir + ${JSON.stringify(`/${dirname(place)}`)})`)
    .replace(/(?<![`\\])\bimport\.meta\.(?:filename|path)\b/g, `(import.meta.dir + ${JSON.stringify(`/${place}`)})`)
    .replace(/(?<![`\\])\bimport\.meta\.url\b/g, `new URL(${JSON.stringify(`./${place}`)}, import.meta.url).href`)
}
