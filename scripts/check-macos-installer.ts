/**
 * Install the Mac app from its disk image and start it, as a new user would.
 *
 *   bun --config=/dev/null scripts/check-macos-installer.ts
 *
 * Run it after `scripts/package-macos.ts`, in a session with a screen. The app
 * gets a home folder of its own and a PATH without Bun, so nothing it needs can
 * come from this computer.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { version } from '../package.json'
import { environmentDescriptorPath } from '../packages/contract/src/environment'

if (process.platform !== 'darwin') throw new Error('The Mac app runs on a Mac.')

const image = resolve(import.meta.dir, `../storage/framework/desktop-dmg/Buddy-${version}.dmg`)
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-installer-')))
const mount = join(directory, 'image')
const home = join(directory, 'home')
const app = join(directory, 'Buddy.app')
const env = { HOME: home, TMPDIR: directory, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/sh', HARNESS_DESKTOP_QUIET: '1' }

function run(command: string[], environment: Record<string, string | undefined> = process.env): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { env: environment, timeout: 60_000 })
  if (exitCode !== 0) throw new Error(`${command.join(' ')} exited with ${exitCode}.\n${stdout}${stderr}`)
  return stdout.toString().trim()
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer().once('error', fail).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => done(port))
    })
  })
}

/** The process and everything it started, so none outlives this check. */
function family(pid: number): number[] {
  const rows = run(['/bin/ps', '-axo', 'pid=,ppid=']).split('\n').map(row => row.trim().split(/\s+/).map(Number))
  const found = [pid]
  for (const parent of found) found.push(...rows.filter(([, ppid]) => ppid === parent).map(([child]) => child!))
  return found
}

/** Sizes of the ordinary windows these processes have on screen. */
function windows(pids: number[]): string[] {
  const script = `ObjC.import('CoreGraphics');
    const pids = ${JSON.stringify(pids)}
    const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0)))
    all.filter(w => pids.includes(w.kCGWindowOwnerPID) && w.kCGWindowLayer === 0 && w.kCGWindowBounds.Width > 400 && w.kCGWindowBounds.Height > 300)
      .map(w => w.kCGWindowBounds.Width + 'x' + w.kCGWindowBounds.Height).join(' ')`
  return run(['/usr/bin/osascript', '-l', 'JavaScript', '-e', script]).split(' ').filter(Boolean)
}

/** Without a terminal the app writes to its log. */
function logs(): { name: string, text: string }[] {
  const folder = join(home, 'Library/Logs')
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.log'))
    .map(name => ({ name, text: readFileSync(join(folder, name), 'utf8') }))
}

let mounted = false
let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined
let output: Promise<string[]> | undefined
try {
  mkdirSync(home)
  run(['/usr/bin/hdiutil', 'attach', image, '-nobrowse', '-readonly', '-mountpoint', mount])
  mounted = true
  cpSync(join(mount, 'Buddy.app'), app, { recursive: true, verbatimSymlinks: true })
  run(['/usr/bin/hdiutil', 'detach', mount, '-force'])
  mounted = false
  run(['/usr/bin/codesign', '--verify', '--deep', '--strict', app])

  console.log(`buddy ${run([join(app, 'Contents/Resources/buddy'), '--version'], env)}`)

  const port = await freePort()
  child = Bun.spawn([join(app, 'Contents/MacOS/Buddy')], { cwd: home, env: { ...env, HARNESS_PORT: String(port) }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])

  let host = false
  let shown: string[] = []
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline && child.exitCode === null && !(host && shown.length)) {
    host ||= await fetch(`http://127.0.0.1:${port}${environmentDescriptorPath}`, { signal: AbortSignal.timeout(2000) }).then(response => response.ok, () => false)
    shown = windows(family(child.pid))
    await Bun.sleep(500)
  }
  if (child.exitCode !== null) throw new Error(`The app quit with code ${child.exitCode}.`)
  if (!host) throw new Error('The app\'s host did not answer within a minute.')
  if (!shown.length) throw new Error('The app showed no window within a minute.')
  if (!existsSync(join(home, 'Library/Application Support/Buddy/database/stacks.sqlite'))) throw new Error('The app made no database in its own folder.')

  // A page can answer while its script or styles could not be built, because the
  // app lacks a file they need. Each page also names the scripts it loads.
  const origin = `http://127.0.0.1:${port}`
  const load = async (path: string) => {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error(`${path} answered ${response.status}.`)
    return response.text()
  }
  const scripts = new Set<string>(['/_stx/code-editor.js'])
  for (const page of ['/', '/threads', '/buddies', '/inbox', '/issues', '/pull-requests', '/usage', '/tools', '/settings/about/licenses']) {
    for (const [, path] of (await load(page)).matchAll(/<script[^>]* src="(\/[^"]+)"/g)) scripts.add(path!)
  }
  if (!scripts.size) throw new Error('The app\'s pages load no scripts.')
  await Promise.all([...scripts].map(load))
  // The build compiled the workspace page. Compiling it again here would mean the app cannot use that copy.
  const plansIn = (folder: string) => readdirSync(join(folder, 'page-plans')).filter(name => name.endsWith('.json')).sort().join()
  const shipped = plansIn(join(app, 'Contents/Resources/app/storage/pages'))
  if (plansIn(join(home, 'Library/Application Support/Buddy/storage/framework/stx')) !== shipped) throw new Error('The app compiled its pages again instead of using the ones it came with.')
  const complaints = logs().flatMap(({ text }) => text.split('\n')).filter(line => /\[stx[^\]]*\] error|File not found/i.test(line))
  if (complaints.length) throw new Error(`The app could not build its pages:\n${complaints.join('\n').slice(0, 2000)}`)

  // A window whose host falls over shows itself soon after.
  await Bun.sleep(5000)
  if (child.exitCode !== null || !windows(family(child.pid)).length) throw new Error('The app opened, then closed by itself.')
  // Whatever the app writes belongs in its data folder. Inside the app it would break the signature.
  run(['/usr/bin/codesign', '--verify', '--deep', '--strict', app])
  console.log(`Buddy ${version} opened a ${shown[0]} window and answered on its port`)
}
catch (error) {
  process.exitCode = 1
  console.error(error instanceof Error ? error.message : error)
}
finally {
  if (child) {
    for (const pid of family(child.pid).reverse()) {
      try { process.kill(pid, 'SIGKILL') }
      catch { /* It has already stopped. */ }
    }
    if (process.exitCode && output) {
      const said = await Promise.race([output, Bun.sleep(3000).then(() => [])])
      for (const text of [...said, ...logs().map(({ name, text }) => `${name}:\n${text}`)]) {
        if (text.trim()) console.error(text.slice(-6000))
      }
    }
  }
  if (mounted) Bun.spawnSync(['/usr/bin/hdiutil', 'detach', mount, '-force'])
  rmSync(directory, { recursive: true, force: true })
}
process.exit()
