/**
 * Collect what an installed Buddy needs in `storage/framework/desktop-app`:
 * its code in one bundle, the templates, config, migrations, and the few npm
 * packages that look for their own files while the app runs.
 * `config/desktop.ts` puts the result in the app's Resources folder.
 *
 *   bun --config=/dev/null scripts/stage-desktop-app.ts
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { bundleClientCodec, CLIENT_CODEC } from '../packages/server/src/client-bundle'
import { bundleCodeEditor, CODE_EDITOR_BUNDLE } from '../packages/server/src/code-editor-asset'
import { noticeFile, packagedLicenses, packLicenses } from '../packages/server/src/open-source-licenses'
import { bundleHighlightWorker, HIGHLIGHT_WORKER } from '../packages/server/src/transcript-highlight-asset'
import { combinePackage } from './support/combine-package'

interface Manifest {
  name: string
  exports?: Record<string, string>
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

const root = resolve(import.meta.dir, '..')
const output = join(root, 'storage/framework/desktop-app')
const app = join(output, 'app')
const manifestOf = (directory: string) => JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as Manifest

/** Files Git knows or would add, so local databases and caches never ship. */
function sourceFiles(...paths: string[]): string[] {
  const listed = Bun.spawnSync(['git', 'ls-files', '-co', '--exclude-standard', '--', ...paths], { cwd: root })
  if (listed.exitCode !== 0) throw new Error('Staging needs a Git checkout.')
  return listed.stdout.toString().split('\n').filter(path => path && existsSync(join(root, path)))
}

/** The folder a package resolves to from `from`, as Node looks it up. */
function packageDirectory(name: string, from: string): string | undefined {
  for (let directory = from; directory.startsWith(root); directory = dirname(directory)) {
    const candidate = join(directory, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
}

/** People run the Claude Code they installed, so its 200 MB executable stays out. */
const separate = (name: string) => name.startsWith('@anthropic-ai/claude-agent-sdk-')
const found = new Set<string>()
function collect(name: string, from: string, optional = false): void {
  if (separate(name)) return
  const directory = packageDirectory(name, from)
  if (!directory) {
    if (optional) return
    throw new Error(`${name}, used by ${relative(root, from) || 'the app'}, is not installed.`)
  }
  if (found.has(directory)) return
  found.add(directory)
  const { dependencies = {}, optionalDependencies = {} } = manifestOf(directory)
  for (const dependency of Object.keys(dependencies)) collect(dependency, directory, dependency in optionalDependencies)
  for (const dependency of Object.keys(optionalDependencies)) collect(dependency, directory, true)
}

function copy(path: string): void {
  mkdirSync(dirname(join(app, path)), { recursive: true })
  cpSync(join(root, path), join(app, path))
}

rmSync(output, { recursive: true, force: true })
mkdirSync(app, { recursive: true })

for (const path of sourceFiles('packages', 'resources', 'config', 'package.json', 'LICENSE.md', 'storage/framework/defaults/stx-components-plugin.ts')) {
  // The bundle holds the packages' code. The rest is their manifests and notices.
  if (/^packages\/[^/]+\/(?:src|test|tests)\//.test(path)) continue
  // The website this project started from and the phone app are not part of this app.
  if (/^resources\/(?:assets|emails|native|stores|views\/(?!buddy))/.test(path)) continue
  copy(path)
}

// A new install starts from the database `buddy migrate` makes, and an update
// applies the files that are new since. Replaying every file would not do: the
// framework also creates tables of its own that some of them expect.
mkdirSync(join(app, 'database/migrations'), { recursive: true })
const scratch = join(output, 'migrated.sqlite')
const migrated = Bun.spawnSync(['./buddy', 'migrate', '--no-generate'], {
  // The app runs on Bun, so Bun prepares its database too.
  cwd: root, env: { ...process.env, BUDDY_RUNTIME: 'bun', HARNESS_RUNTIME: 'bun', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: scratch }, stderr: 'pipe',
})
if (migrated.exitCode !== 0) throw new Error(`buddy migrate failed:\n${migrated.stderr.toString().slice(-2000)}${migrated.stdout.toString().slice(-2000)}`)
const template = new Database(scratch)
// The framework adds an OAuth client with its own secret. Buddy has no use
// for it, and no two installs may share one.
template.exec('DELETE FROM oauth_clients')
const migrations = template.query<{ migration: string }, []>('SELECT migration FROM migrations ORDER BY id').all().map(row => row.migration)
for (const name of migrations) cpSync(join(root, 'database/migrations', name), join(app, 'database/migrations', name))
for (const { name } of template.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'migrations'").all()) {
  // The framework starts each audit log at the same fixed hash, with no entries.
  const filter = name === 'audit_chains' ? ' WHERE seq != 0' : ''
  const { rows } = template.query<{ rows: number }, []>(`SELECT count(*) AS rows FROM "${name}"${filter}`).get()!
  if (rows) throw new Error(`A new database has ${rows} row(s) in ${name}. Every install would share them.`)
}
template.exec(`VACUUM INTO '${join(app, 'database/template.sqlite')}'`)
template.close()
for (const suffix of ['', '-wal', '-shm']) rmSync(scratch + suffix, { force: true })

for (const directory of readdirSync(join(root, 'packages'))) {
  const source = join(root, 'packages', directory)
  for (const dependency of Object.keys(manifestOf(source).dependencies ?? {})) {
    if (!dependency.startsWith('@buddy/') && dependency !== '@buddysh/buddy') collect(dependency, source)
  }
}
for (const name of ['@stacksjs/components', '@stacksjs/desktop', '@iconify-json/hugeicons', 'bun-plugin-stx']) collect(name, root)

const loaders: Record<string, 'js' | 'ts'> = { '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'ts' }
/** The npm packages a file loads. Type-only imports are gone by the time it runs. */
function packagesIn(path: string): string[] {
  const loader = loaders[extname(path)]
  if (!loader) return []
  return new Bun.Transpiler({ loader }).scanImports(readFileSync(path, 'utf8'))
    .map(({ path: specifier }) => /^(@[a-z][^/]*\/[^/]+|[a-z][^/:]*)(?:\/|$)/.exec(specifier)?.[1])
    .filter(name => name !== undefined)
}

/**
 * stx builds each page's script when it first renders the page, from the
 * modules the template names. Those stay as source, with what they import.
 */
const pageModules = new Set<string>()
const workspaces = new Set<string>()
function keepSource(path: string): void {
  if (pageModules.has(path)) return
  pageModules.add(path)
  if (!existsSync(join(app, path))) copy(path)
  const source = readFileSync(join(root, path), 'utf8')
  for (const match of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*(['"])(\.{1,2}\/[^'"\n]+|@buddy\/[^'"\n]+)\1/g)) {
    const specifier = match[2]!
    if (specifier.startsWith('@buddy/')) {
      const [, name, subpath] = /^@buddy\/([^/]+)(\/.+)?$/.exec(specifier)!
      const entry = manifestOf(join(root, 'packages', name!)).exports?.[subpath ? `.${subpath}` : '.']
      if (!entry || subpath) throw new Error(`${path} imports ${specifier}, which the installed app cannot find.`)
      workspaces.add(name!)
      keepSource(join('packages', name!, entry))
      continue
    }
    const target = join(dirname(path), specifier)
    const file = [target, `${target}.ts`, `${target}.stx`, `${target}/index.ts`]
      .find(candidate => existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile())
    if (!file) throw new Error(`${path} imports ${specifier}, which does not exist.`)
    keepSource(file)
  }
}
for (const path of sourceFiles('resources', 'config')) {
  if (/\.(?:stx|ts)$/.test(path) && existsSync(join(app, path))) keepSource(path)
}
// Workspace packages are links in a checkout. A bundle cannot rely on links
// surviving the copy, so each one re-exports the real file.
for (const name of workspaces) {
  const target = join(app, 'node_modules/@buddy', name)
  const entry = join(app, 'packages', name, manifestOf(join(root, 'packages', name)).exports!['.']!)
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'index.ts'), `export * from ${JSON.stringify(relative(target, entry))}\n`)
  writeFileSync(join(target, 'package.json'), `${JSON.stringify({ name: `@buddy/${name}`, type: 'module', exports: './index.ts' }, null, 2)}\n`)
}

const unused = /\.(?:d\.[cm]?ts|map|tsbuildinfo)$/
/** Playwright's viewers for recorded traces and test reports, and the projects Craft makes phone apps from. */
const left = /\/node_modules\/(?:playwright-core\/lib\/vite|craft-native\/dist\/(?:android|ios|macos)\/templates)$/
function packageFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.name === 'node_modules' || left.test(path) || unused.test(path)) return []
    return entry.isDirectory() ? packageFiles(path) : [path]
  })
}

/**
 * Packages the app needs as they are, because they or stx find files in them
 * by path or by name while the app runs. With them go the packages their code
 * can load: stx resolves some of those by name too, where no bundler sees it.
 */
const whole = new Set<string>()
function keepWhole(name: string, from: string): void {
  const directory = packageDirectory(name, from)
  if (!directory || !found.has(directory) || whole.has(directory)) return
  whole.add(directory)
  for (const path of packageFiles(directory)) {
    // The app calls these packages, never their commands.
    if (basename(path) === `cli${extname(path)}` || relative(directory, path).split('/').includes('bin')) continue
    for (const imported of packagesIn(path)) keepWhole(imported, directory)
  }
}
for (const name of ['@stacksjs/components', '@stacksjs/stx', '@iconify-json/hugeicons', '@iconify-json/f7', 'playwright-core']) keepWhole(name, root)
for (const path of pageModules) {
  for (const name of packagesIn(join(root, path))) keepWhole(name, dirname(join(root, path)))
}

for (const directory of found) {
  // The licenses page reads every package's manifest and notices, and most licenses ask for them.
  const files = whole.has(directory)
    ? packageFiles(directory)
    : readdirSync(directory).filter(name => name === 'package.json' || noticeFile.test(name)).map(name => join(directory, name))
  for (const path of files) {
    const target = join(app, relative(root, path))
    mkdirSync(dirname(target), { recursive: true })
    cpSync(path, target, { dereference: true })
  }
}

const bundle = join(app, 'packages/server/bundle')
const built = await Bun.build({
  entrypoints: ['app/Desktop/main.ts', 'app/Desktop/buddy.ts', 'app/Desktop/prepare-pages.ts', 'packages/drivers/src/claude-history-worker.ts', 'packages/drivers/src/chatgpt/token-helper.ts']
    .map(path => join(root, path)),
  outdir: bundle,
  target: 'bun',
  splitting: true,
  minify: { whitespace: true, syntax: true },
  naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]' },
  plugins: [{
    name: 'whole-packages',
    setup(build) {
      build.onResolve({ filter: /^(?:@[a-z]|[a-z])[^:]*$/ }, ({ path, importer }) => {
        const name = path.split('/').slice(0, path.startsWith('@') ? 2 : 1).join('/')
        const directory = packageDirectory(name, dirname(importer))
        // Only a copy the bundle would find again under the app's own node_modules.
        if (directory && whole.has(directory) && directory === join(root, 'node_modules', name)) return { path, external: true }
      })
    },
  }],
})
if (!built.success) throw new AggregateError(built.logs, 'The app could not be bundled.')
for (const path of readdirSync(bundle)) {
  // A bundler can write this computer's folders into code that asks where it is.
  if (readFileSync(join(bundle, path), 'utf8').includes(root)) throw new Error(`${path} names a folder that only exists on this computer.`)
}
cpSync(join(root, 'packages/server/src/pty-shim.c'), join(bundle, 'pty-shim.c'))
for (const [name, contents] of [[CLIENT_CODEC, await bundleClientCodec()], [HIGHLIGHT_WORKER, await bundleHighlightWorker()], [CODE_EDITOR_BUNDLE, await bundleCodeEditor()]] as const) {
  if (!contents) throw new Error(`${name} could not be built.`)
  writeFileSync(join(bundle, name), contents)
}

// stx has a file for each of its modules, and a page needs hundreds of them.
const stxEntries = new Set(['index'])
for (const path of readdirSync(bundle)) {
  for (const [, entry] of readFileSync(join(bundle, path), 'utf8').matchAll(/["']@stacksjs\/stx\/([\w./-]+)["']/g)) stxEntries.add(entry!)
}
const combined = await combinePackage(join(app, 'node_modules/@stacksjs/stx'), [...stxEntries], ['acorn', 'entities', 'eslint-scope', 'esrecurse', 'estraverse'])

// Finding them again means opening every package's folder.
writeFileSync(join(app, packagedLicenses), await packLicenses(app))

// The first page a new install opens is as quick as the ones after it. The home
// and data folders are scratch ones, so nothing of this computer gets into a page.
const pages = join(output, 'pages')
const { PATH = '', TMPDIR = '' } = process.env
mkdirSync(pages, { recursive: true })
const prepared = Bun.spawnSync([process.execPath, '--config=/dev/null', '--no-env-file', join(bundle, 'prepare-pages.js'), join(app, 'storage/pages')], {
  cwd: app, env: { HOME: pages, PATH, TMPDIR, BUDDY_DATA_DIR: pages, HARNESS_DATA_DIR: pages }, stderr: 'pipe',
})
if (prepared.exitCode !== 0) throw new Error(`The app's pages could not be compiled:\n${prepared.stderr.toString().slice(-2000)}`)
rmSync(pages, { recursive: true, force: true })
rmSync(join(bundle, 'prepare-pages.js'))

writeFileSync(join(output, 'bun'), `#!/bin/sh
# Run the app's own executable as Bun.
BUN_BE_BUN=1 exec "$(dirname "$0")/../MacOS/Buddy" --config=/dev/null --no-env-file "$@"
`)
chmodSync(join(output, 'bun'), 0o755)

// Settings links this into the PATH, so $0 may be that link.
writeFileSync(join(output, 'buddy'), `#!/bin/sh
# The buddy command, run by the app it came with.
self=$(/usr/bin/readlink "$0") || self=$0
resources=$(dirname "$self")
exec "$resources/bun" "$resources/app/packages/server/bundle/buddy.js" "$@"
`)
chmodSync(join(output, 'buddy'), 0o755)

const megabytes = Number(Bun.spawnSync(['du', '-sk', output]).stdout.toString().split('\t')[0]) / 1024
console.log(`Staged a bundle, ${whole.size} of ${found.size} packages, ${combined} stx modules combined, and ${migrations.length} migrations, ${megabytes.toFixed(0)} MB, in ${relative(process.cwd(), output)}`)
