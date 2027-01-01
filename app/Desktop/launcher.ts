import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { migrateCompiledDatabase } from '@stacksjs/database/compiled-migrations'
import { logToFileWhenDetached } from '@stacksjs/desktop-build/agent-launcher'
import { applyWidenedPath, desktopAppPaths, pickAgentPort } from '@stacksjs/desktop-build/webview-agent'
import { installPreparedPages, pageStateDirectory } from '@buddy/server/prepared-pages'
import { joinPaths, loginShellPath } from './shell-path'

/**
 * The executable inside Buddy.app.
 *
 * It prepares what a checkout already has: a data folder, a migrated
 * database, compiled pages, and the PATH a terminal would have, so agent CLIs are found. Then
 * it runs the same code from Resources/app. The executable is a compiled Bun
 * binary, so it also serves as that code's runtime, through Resources/bun.
 */
const resources = join(dirname(process.execPath), '../Resources')
const app = join(resources, 'app')
const main = join(app, 'packages/server/bundle/main.js')
// Buddy was called Harness. Data kept under that name is used where it is,
// because saved worktrees and their Git records hold its full path.
const earlier = desktopAppPaths('Harness')
const current = desktopAppPaths('Buddy')
const holdsDatabase = (folder: string) => existsSync(join(folder, 'database/stacks.sqlite'))
const paths = !holdsDatabase(current.dataDir) && holdsDatabase(earlier.dataDir) ? earlier : current
logToFileWhenDetached(paths.logFile)

async function start(): Promise<number> {
  const dataDir = process.env.BUDDY_DATA_DIR || process.env.HARNESS_DATA_DIR || paths.dataDir
  mkdirSync(join(dataDir, 'database'), { recursive: true, mode: 0o700 })

  applyWidenedPath()
  process.env.PATH = joinPaths(await loginShellPath(), process.env.PATH)

  const databasePath = join(dataDir, 'database/stacks.sqlite')
  if (!existsSync(databasePath)) {
    copyFileSync(join(app, 'database/template.sqlite'), databasePath)
    chmodSync(databasePath, 0o600)
  }
  const directory = join(app, 'database/migrations')
  const migrations = Object.fromEntries(readdirSync(directory)
    .filter(name => name.endsWith('.sql')).sort()
    .map(name => [name, readFileSync(join(directory, name), 'utf8')]))
  const { applied, backup } = migrateCompiledDatabase({
    databasePath, migrations, backupDir: join(dataDir, 'database/backups'),
  })
  if (applied.length) console.log(`Applied ${applied.length} database change(s).${backup ? ` The previous database is at ${backup}.` : ''}`)

  // Without them the app compiles the pages itself, only later.
  try { installPreparedPages(join(app, 'storage/pages'), pageStateDirectory(dataDir)) }
  catch (error) { console.error('The prepared pages could not be copied:', error) }

  // The same port each time, because the window keeps drafts per address.
  const port = String(pickAgentPort({ port: Number(process.env.BUDDY_PORT || process.env.HARNESS_PORT) || undefined, portFile: join(dataDir, 'host.port') }))
  const child = Bun.spawn([join(resources, 'bun'), main, ...process.argv.slice(2)], {
    cwd: app,
    env: {
      ...process.env,
      BUDDY_DATA_DIR: dataDir,
      HARNESS_DATA_DIR: dataDir,
      BUDDY_PORT: port,
      HARNESS_PORT: port,
      CRAFT_BIN: join(dirname(process.execPath), 'craft-runtime'),
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      stopping = true
      child.kill(signal)
    })
  }
  await Promise.all([forward(child.stdout, console.log), forward(child.stderr, console.error)])
  const code = await child.exited
  return stopping ? 0 : code
}

async function forward(stream: ReadableStream<Uint8Array>, write: (line: string) => void): Promise<void> {
  let rest = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n')
    rest = lines.pop() ?? ''
    lines.forEach(line => write(line))
  }
  if (rest) write(rest)
}

/** Say why, in a window: an app that quits without a word looks broken. */
function explain(reason: string): void {
  console.error(reason)
  if (process.env.BUDDY_DESKTOP_QUIET || process.env.HARNESS_DESKTOP_QUIET) return
  Bun.spawnSync(['osascript', '-e', 'on run argv', '-e', 'display alert "Buddy could not start" message (item 1 of argv) as critical', '-e', 'end run', `${reason}\n\nLog: ${paths.logFile}`])
}

try {
  if (!existsSync(main)) throw new Error('Part of the app is missing. Install Buddy again.')
  const code = await start()
  if (code !== 0) explain(`Buddy stopped unexpectedly (code ${code}).`)
  process.exit(code)
}
catch (error) {
  explain(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
