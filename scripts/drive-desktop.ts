/**
 * Drive terminal input, resizing, reconnect, and exit in a real Craft window.
 * From the repo root: bun --config=/dev/null scripts/drive-desktop.ts
 * CRAFT_BIN selects a compiled Craft executable. HARNESS_DESKTOP_SHELL=den
 * uses the Den binary on PATH and checks its interactive exit status.
 * HARNESS_SCREENSHOT_DIR keeps the captures in a chosen directory.
 * Run in a GUI session with Accessibility permissions.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { Database } from 'bun:sqlite'
import { version } from '../package.json'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/index'

if (process.platform !== 'darwin') throw new Error('This drive requires a macOS GUI session.')

function isNativeExecutable(path: string): boolean {
  const result = Bun.spawnSync(['/usr/bin/file', '-bL', path], { stderr: 'ignore' })
  return result.exitCode === 0 && result.stdout.toString().startsWith('Mach-O')
}

function resolveCraftExecutable(candidate: string | null | undefined): string | undefined {
  if (!candidate || !existsSync(candidate)) return
  const path = resolve(candidate)
  if (isNativeExecutable(path)) return path

  // The drive copies Craft into a test bundle. Pantry's launcher uses paths
  // relative to its own installation and cannot be moved into that bundle.
  const pantry = Bun.which('pantry')
  if (!pantry) return
  const result = Bun.spawnSync([pantry, 'which', '--resolve', path], { stderr: 'ignore' })
  const target = result.stdout.toString().trim()
  if (result.exitCode === 0 && target && isNativeExecutable(target)) return target
}

const craft = process.env.CRAFT_BIN
  ? resolveCraftExecutable(process.env.CRAFT_BIN)
  : resolveCraftExecutable(Bun.which('craft'))
    ?? resolveCraftExecutable(join(homedir(), 'Code/Tools/craft/packages/zig/zig-out/bin/craft'))
if (!craft) throw new Error('Set CRAFT_BIN to the path of a compiled macOS Craft executable.')
const shell = process.env.HARNESS_DESKTOP_SHELL ?? 'system'
if (shell !== 'system' && shell !== 'den') throw new Error('HARNESS_DESKTOP_SHELL must be system or den.')

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-desktop-drive-')))
const output = process.env.HARNESS_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), 'harness-desktop-evidence-'))
const databasePath = join(dir, 'fixture.sqlite')
const projectDir = join(dir, 'fixture-project')
const helper = join(dir, 'desktop-drive')
const app = join(dir, 'Buddy Desktop Drive.app')
const title = 'Buddy Desktop Drive'
const executable = join(app, 'Contents/MacOS/craft')
const marker = join(projectDir, 'desktop-terminal-proof.txt')
const retainedDirectory = join(projectDir, 'retained')
const historyText = 'Retained terminal history'
let host: Awaited<ReturnType<typeof serve>> | undefined
let pid: number | undefined

function run(command: string, args: string[]) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 30_000 }).trim()
}

async function waitFor<T>(observe: () => T | Promise<T>, label: string, timeout = 20_000): Promise<NonNullable<T>> {
  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    const value = await observe()
    if (value) return value
    await Bun.sleep(200)
  }
  throw new Error(`Timed out waiting for ${label}.`)
}

function capture(windowId: string, name: string) {
  const path = join(output, name)
  run('/usr/sbin/screencapture', ['-x', '-l', windowId, path])
  run(helper, ['check-capture', path])
  console.log(`Captured ${path}`)
}

function windowHasText(owner: string, ...expected: string[]) {
  try {
    execFileSync(helper, ['check-text', owner, ...expected], { timeout: 2500, stdio: 'ignore' })
    return true
  }
  catch { return false }
}

function waitForWindowText(owner: string, ...expected: string[]) {
  return waitFor(() => windowHasText(owner, ...expected), 'the terminal to show ' + expected.join(' and '))
}

function activateWindow(owner: string) {
  return waitFor(() => {
    try {
      run(helper, ['foreground', owner])
      return true
    }
    catch { return false }
  }, 'the Craft window to become foreground', 12_000)
}

function pressWindowAction(owner: string, label: string) {
  return waitFor(() => {
    try {
      run(helper, ['foreground', owner])
      run(helper, ['press-action', owner, label])
      return true
    }
    catch { return false }
  }, 'the Craft accessibility action for ' + label)
}

function waitForWindowFocus(owner: string, label: string) {
  return waitFor(() => {
    try {
      run(helper, ['check-focus', owner, label])
      return true
    }
    catch { return false }
  }, 'keyboard focus on ' + label)
}

async function typeCommand(owner: string, command: string) {
  await activateWindow(owner)
  await waitForWindowFocus(owner, 'input and output')
  execFileSync('/usr/bin/osascript', {
    input: 'tell application "System Events" to keystroke ' + JSON.stringify(command),
    timeout: 15_000,
  })
  await activateWindow(owner)
  await waitForWindowFocus(owner, 'input and output')
  run(helper, ['enter', owner])
}

function readTerminalSize(file: string) {
  return waitFor(() => {
    const path = join(projectDir, file)
    if (!existsSync(path)) return
    const match = /^(\d+)\s+(\d+)$/u.exec(readFileSync(path, 'utf8').trim())
    if (match) return { rows: Number(match[1]), cols: Number(match[2]) }
  }, file + ' to record PTY dimensions')
}

try {
  mkdirSync(output, { recursive: true })
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  copyFileSync(craft, executable)
  writeFileSync(join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>craft</string>
  <key>CFBundleIdentifier</key><string>com.stacksjs.harness.desktop-drive</string>
  <key>CFBundleName</key><string>Buddy Desktop Drive</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>`)
  run('/usr/bin/codesign', ['--force', '--sign', '-', app])
  run('/usr/bin/xcrun', ['swiftc', join(import.meta.dir, 'desktop-drive.swift'), '-o', helper])
  mkdirSync(retainedDirectory, { recursive: true })
  writeFileSync(join(projectDir, 'history-proof.txt'), historyText + '\n')
  writeFileSync(join(projectDir, 'redraw-probe.sh'), [
    'set -e',
    'mode=$(stty -g)',
    'stty -icanon -echo',
    ': > ../redraw-ready',
    'dd bs=1 count=1 of=../redraw-key.bin 2>/dev/null',
    'stty "$mode"',
    ': > ../redraw-restored',
  ].join('\n') + '\n')
  writeFileSync(join(projectDir, 'caret-probe.sh'), [
    "printf '\\033[?1049h\\033[2J\\033[HCaret fixture\\033[3;1H界é👩‍💻\\033[6 q'",
    ': > ../caret-painted',
    'read -r line',
    "printf '\\033[?1049l\\033[0 q\\033[?25h'",
    ': > ../caret-restored',
  ].join('\n') + '\n')
  run('git', ['-C', projectDir, 'init', '-q'])
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  process.env.TERM_PROGRAM = 'fixture-launcher'
  process.env.TERM_PROGRAM_VERSION = 'fixture-launcher-version'
  delete process.env.COLORTERM
  host = await serve({ port: 0, databasePath })
  const workspaceId = derivedId('desktop-workspace')
  const sessionId = derivedId('desktop-session')
  await host.engine.dispatch({ id: 'desktop-workspace', at: Date.now(), command: { type: 'workspace.register', path: projectDir, trusted: true } })
  await host.engine.dispatch({ id: 'desktop-session', at: Date.now(), command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  if (shell === 'den') await host.engine.dispatch({ id: 'desktop-shell', at: Date.now(), command: { type: 'settings.update', changes: { terminalShell: shell } } })
  const base = 'http://127.0.0.1:' + host.server.port
  async function launchWindow(width: number) {
    host?.markWindowSpawned()
    const owner = run(helper, ['launch', app, '--url', base + '/s/' + sessionId, '--title', title, '--app-name', title,
      '--width', String(width), '--height', '760', '--persistent-storage', '--web-sidebar-material', '--web-sidebar-width', '280'])
    const processId = Number(owner)
    if (!/^\d+$/u.test(owner) || !Number.isSafeInteger(processId) || processId <= 1) throw new Error('Launch Services did not return the Craft process ID.')
    pid = processId
    const windowId = await waitFor(() => {
      try { return run(helper, ['window', owner]) }
      catch { return '' }
    }, 'the Craft fixture window')
    await waitFor(async () => {
      const result = await fetch(base + '/native-probe').then(response => response.json()) as { craft?: boolean, phase?: string }
      return result.craft && result.phase === 'mounted'
    }, 'the Craft workspace to mount', 45_000)
    return { owner, processId, windowId }
  }

  const { owner, processId, windowId } = await launchWindow(1100)
  capture(windowId, 'craft-workspace.png')
  await activateWindow(owner)
  run(helper, ['focus-page', owner])
  run(helper, ['toggle-terminal', owner])
  await waitForWindowFocus(owner, 'input and output')
  await activateWindow(owner)
  run(helper, ['focus-previous', owner])
  await waitForWindowFocus(owner, 'Message')
  capture(windowId, 'craft-composer-keyboard-focus.png')
  await activateWindow(owner)
  run(helper, ['focus-next', owner])
  await waitForWindowFocus(owner, 'input and output')
  console.log('Shift+F6 moved to the composer and F6 restored terminal focus.')
  await Bun.sleep(300)
  await typeCommand(owner, 'echo dt-$((40+5)) "$SHELL" > desktop-terminal-proof.txt')
  const executablePath = await waitFor(() => {
    if (!existsSync(marker)) return ''
    const proof = /^dt-45 (.+)$/u.exec(readFileSync(marker, 'utf8').trim())
    return proof?.[1] ?? ''
  }, 'the terminal command output')
  if (shell === 'den' && basename(executablePath) !== 'den') throw new Error('The terminal command ran under ' + executablePath)
  await typeCommand(owner, 'echo "$TERM_PROGRAM" "$TERM_PROGRAM_VERSION" "$COLORTERM" > terminal-environment.txt')
  const environmentFile = join(projectDir, 'terminal-environment.txt')
  await waitFor(() => existsSync(environmentFile) && readFileSync(environmentFile, 'utf8').trim() === `harness ${version} truecolor`,
    'the terminal to report the Buddy identity and truecolor')
  await typeCommand(owner, "printf '\\033[38;2;118;184;255mCOLOR_%s\\033[0m\\n' CHECK")
  await waitForWindowText(owner, 'COLOR_CHECK')
  capture(windowId, 'craft-terminal-truecolor.png')

  run(helper, ['foreground', owner])
  execFileSync('/usr/bin/osascript', {
    input: [
      'tell application "System Events"',
      'keystroke ' + JSON.stringify('echo AXB > fd.txt'),
      'repeat ' + 'XB > fd.txt'.length + ' times',
      'key code 123',
      'end repeat',
      'key code 117',
      'end tell',
    ].join('\n'),
    timeout: 15_000,
  })
  await activateWindow(owner)
  await waitForWindowFocus(owner, 'input and output')
  run(helper, ['enter', owner])
  const deleteMarker = join(projectDir, 'fd.txt')
  await waitFor(() => existsSync(deleteMarker) && readFileSync(deleteMarker, 'utf8').trim() === 'AB',
    'Forward Delete to remove the character under the cursor')
  console.log('Forward Delete removed the character under the cursor in Craft.')
  capture(windowId, 'craft-terminal.png')

  await typeCommand(owner, 'cd retained && cat ../history-proof.txt && stty size > ../size-before.txt')
  const before = await readTerminalSize('size-before.txt')
  run(helper, ['resize', owner, '800', '760'])
  await Bun.sleep(600)
  await typeCommand(owner, 'stty size > ../size-after.txt')
  const after = await readTerminalSize('size-after.txt')
  if (after.cols >= before.cols || after.cols <= 0 || after.rows <= 0) {
    throw new Error(`Window resize did not update the PTY from ${before.cols} to a smaller column count. Got ${after.cols}.`)
  }
  await waitForWindowText(owner, historyText)
  capture(windowId, 'craft-terminal-resized.png')
  console.log(`PTY resized from ${before.cols}×${before.rows} to ${after.cols}×${after.rows}.`)

  run(helper, ['quit', owner])
  await waitFor(() => {
    try { process.kill(processId, 0) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
      throw error
    }
    return false
  }, 'the first Craft process to exit')
  pid = undefined
  // Require a fresh mount report from the second real window.
  const reset = await fetch(base + '/native-probe', { method: 'POST', body: JSON.stringify({ phase: 'awaiting-relaunch' }) })
  if (!reset.ok) throw new Error('Could not reset the native mount probe.')
  const reattached = await launchWindow(800)
  if (reattached.processId === processId) throw new Error('Craft reused the original process.')
  run(helper, ['foreground', reattached.owner])
  await waitForWindowText(reattached.owner, historyText)
  capture(reattached.windowId, 'craft-terminal-reattached.png')
  await pressWindowAction(reattached.owner, 'Terminal actions')
  await waitForWindowText(reattached.owner, 'Jump to latest')
  await pressWindowAction(reattached.owner, 'Jump to latest')
  await typeCommand(reattached.owner, 'sh ../redraw-probe.sh')
  await waitFor(() => existsSync(join(projectDir, 'redraw-ready')), 'the terminal program to await a key')
  run(helper, ['redraw-terminal', reattached.owner])
  await waitFor(() => {
    const path = join(projectDir, 'redraw-key.bin')
    return existsSync(join(projectDir, 'redraw-restored')) && existsSync(path) && readFileSync(path).equals(Buffer.from([12]))
  }, 'Command+K to deliver one form feed to the live terminal')
  console.log('Command+K delivered one form feed to the live terminal.')
  await pressWindowAction(reattached.owner, 'Terminal actions')
  await waitForWindowText(reattached.owner, 'Clear terminal output')
  capture(reattached.windowId, 'craft-terminal-clear-action.png')
  await pressWindowAction(reattached.owner, 'Clear terminal output')
  await waitFor(() => !windowHasText(reattached.owner, historyText), 'cleared terminal output')
  capture(reattached.windowId, 'craft-terminal-cleared.png')
  await typeCommand(reattached.owner, 'pwd > ../directory-after.txt')
  const directoryProof = join(projectDir, 'directory-after.txt')
  await waitFor(() => existsSync(directoryProof) && readFileSync(directoryProof, 'utf8').trim() === retainedDirectory,
    'the reattached shell to retain its working directory')
  await typeCommand(reattached.owner, "sh ../caret-probe.sh && printf 'Main screen %s\\n' restored")
  await waitFor(() => existsSync(join(projectDir, 'caret-painted')), 'the shell to write the alternate screen')
  await waitForWindowText(reattached.owner, 'Caret fixture')
  capture(reattached.windowId, 'craft-terminal-caret-alternate.png')
  run(helper, ['enter', reattached.owner])
  await waitFor(() => existsSync(join(projectDir, 'caret-restored')), 'the shell to restore the main screen')
  await waitForWindowText(reattached.owner, 'Main screen restored')
  await waitFor(() => !windowHasText(reattached.owner, 'Caret fixture'), 'alternate-screen output to disappear')
  await typeCommand(reattached.owner, 'export HARNESS_DESKTOP_RESTART_SENTINEL=before-exit')
  await typeCommand(reattached.owner, 'echo "$HARNESS_DESKTOP_RESTART_SENTINEL" > ../before-exit.txt')
  const exitMarker = join(projectDir, 'before-exit.txt')
  await waitFor(() => existsSync(exitMarker) && readFileSync(exitMarker, 'utf8').trim() === 'before-exit',
    'the original shell to hold the restart sentinel')
  await typeCommand(reattached.owner, 'exit 7')
  try {
    await waitForWindowText(reattached.owner, 'exited (7)', 'Restart terminal')
  }
  catch (error) {
    try { capture(reattached.windowId, 'craft-terminal-exit-failure.png') }
    catch (captureError) { console.error('Could not capture failed terminal exit:', captureError) }
    throw error
  }
  capture(reattached.windowId, 'craft-terminal-exited.png')
  await pressWindowAction(reattached.owner, 'Restart terminal')
  const restartMarker = join(projectDir, 'restart-proof.txt')
  try {
    await waitFor(() => {
      run(helper, ['foreground', reattached.owner])
      return !windowHasText(reattached.owner, 'Restart terminal')
    }, 'the exited terminal controls to be replaced')
    if (shell === 'den') await waitForWindowText(reattached.owner, 'Ready')
    await typeCommand(reattached.owner, 'echo "restarted:$HARNESS_DESKTOP_RESTART_SENTINEL" > restart-proof.txt')
    await waitFor(() => existsSync(restartMarker) && readFileSync(restartMarker, 'utf8').trim() === 'restarted:',
      'a fresh shell to accept input without inheriting the exited shell variable')
  }
  catch (error) {
    try { capture(reattached.windowId, 'craft-terminal-restart-failure.png') }
    catch (captureError) { console.error('Could not capture failed terminal restart:', captureError) }
    throw error
  }
  await waitForWindowFocus(reattached.owner, 'input and output')
  capture(reattached.windowId, 'craft-terminal-restarted.png')
  console.log(`DESKTOP DRIVE: PASS (${shell} shell ${executablePath}, Ctrl+backtick, marker dt-45, resize, reconnect, exit 7, restart)`)
}
finally {
  if (pid && Number.isSafeInteger(pid) && pid > 1) {
    try { process.kill(pid, 'SIGTERM') }
    catch {}
  }
  host?.stop()
  rmSync(dir, { recursive: true, force: true })
}
