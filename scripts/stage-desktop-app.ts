/**
 * Collect what an installed Buddy needs in `storage/framework/desktop-app`:
 * the packages, templates, config, migrations, and the npm packages those use.
 * `config/desktop.ts` puts the result in the app's Resources folder.
 *
 *   bun --config=/dev/null scripts/stage-desktop-app.ts
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'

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
const left = (name: string) => name.startsWith('@anthropic-ai/claude-agent-sdk-')
const found = new Set<string>()
function collect(name: string, from: string, optional = false): void {
  if (left(name)) return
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

rmSync(output, { recursive: true, force: true })
mkdirSync(app, { recursive: true })

for (const path of sourceFiles('packages', 'resources', 'config', 'app/Desktop', 'app/Support', 'package.json', 'LICENSE.md', 'storage/framework/defaults/stx-components-plugin.ts')) {
  if (/^packages\/[^/]+\/(?:test|tests)\//.test(path)) continue
  mkdirSync(dirname(join(app, path)), { recursive: true })
  cpSync(join(root, path), join(app, path))
}

// A new install starts from the database `buddy migrate` makes, and an update
// applies the files that are new since. Replaying every file would not do: the
// framework also creates tables of its own that some of them expect.
mkdirSync(join(app, 'database/migrations'), { recursive: true })
const scratch = join(output, 'migrated.sqlite')
const migrated = Bun.spawnSync(['./buddy', 'migrate', '--no-generate'], {
  // The app runs on Bun, so Bun prepares its database too.
  cwd: root, env: { ...process.env, HARNESS_RUNTIME: 'bun', DB_CONNECTION: 'sqlite', DB_DATABASE_PATH: scratch }, stderr: 'pipe',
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
  const { name, exports = {}, dependencies = {} } = manifestOf(source)
  for (const dependency of Object.keys(dependencies)) {
    if (!dependency.startsWith('@harness/')) collect(dependency, source)
  }
  // Workspace packages are links in a checkout. A bundle cannot rely on links
  // surviving the copy, so each entry point re-exports the real file.
  const target = join(app, 'node_modules', name)
  mkdirSync(target, { recursive: true })
  const entries = Object.entries(exports).map(([subpath, file]) => {
    const stub = subpath === '.' ? 'index.ts' : `${basename(subpath)}.ts`
    writeFileSync(join(target, stub), `export * from ${JSON.stringify(relative(target, join(app, 'packages', directory, file)))}\n`)
    return [subpath, `./${stub}`]
  })
  writeFileSync(join(target, 'package.json'), `${JSON.stringify({ name, type: 'module', exports: Object.fromEntries(entries) }, null, 2)}\n`)
}
for (const name of ['@stacksjs/components', '@stacksjs/desktop', '@iconify-json/hugeicons', 'bun-plugin-stx']) collect(name, root)

const unused = /\.(?:d\.[cm]?ts|map|tsbuildinfo)$/
for (const directory of found) {
  cpSync(directory, join(app, relative(root, directory)), {
    recursive: true,
    dereference: true,
    // Nested packages are collected on their own, when something uses them.
    filter: path => path === directory || (basename(path) !== 'node_modules' && !unused.test(path)),
  })
}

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
exec "$resources/bun" "$resources/app/app/Desktop/buddy.ts" "$@"
`)
chmodSync(join(output, 'buddy'), 0o755)

const megabytes = Number(Bun.spawnSync(['du', '-sk', output]).stdout.toString().split('\t')[0]) / 1024
console.log(`Staged ${found.size} packages and ${migrations.length} migrations, ${megabytes.toFixed(0)} MB, in ${relative(process.cwd(), output)}`)
