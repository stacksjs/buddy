import type { SimulatorStep } from '@stacksjs/mobile/testing'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { generateXcodeProject, resolveXcodegen } from '@stacksjs/actions/build/ios-toolchain'
import { prepareIosSimulatorDriver, serializeSimulatorSteps } from '@stacksjs/mobile/testing'
import { companionText, startCompanionHost } from './support/companion-host'

/** Walks the installed iPhone app through pairing, reading, approving, and starting a thread. */
const [appArgument, artifactsArgument] = process.argv.slice(2)
if (!appArgument || !artifactsArgument)
  throw new Error('Usage: bun --config=/dev/null scripts/drive-companion-ios.ts <simulator-app> <artifacts-directory>')
const app = resolve(appArgument)
const artifacts = resolve(artifactsArgument)
mkdirSync(artifacts, { recursive: true })
const root = mkdtempSync(join(tmpdir(), 'harness-companion-ios-'))
const abort = new AbortController()
const stop = () => abort.abort()
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

async function run(command: string[], cwd = root): Promise<string> {
  console.log(command.join(' '))
  const child = Bun.spawn(command, { cwd, stdout: 'pipe', stderr: 'inherit', signal: abort.signal })
  const [text, status] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (status !== 0) console.log(text.slice(-12_000))
  assert.equal(status, 0, command.join(' '))
  return text.trim()
}

const host = await startCompanionHost()
const steps = (): SimulatorStep[] => [
  { command: 'activate' },
  { command: 'expectid', text: 'pair', seconds: 120 },
  { command: 'shot', name: 'welcome' },
  { command: 'tapid', text: 'pair' },
  { command: 'expectid', text: 'address', seconds: 30 },
  { command: 'typeid', id: 'address', text: `http://127.0.0.1:${host.port}` },
  { command: 'typeid', id: 'code', text: host.code() },
  { command: 'shot', name: 'pair' },
  { command: 'tapid', text: 'submit' },
  { command: 'expect', text: companionText.title, seconds: 30 },
  { command: 'tree', name: 'threads' },
  { command: 'shot', name: 'threads' },
  { command: 'tap', text: companionText.title },
  { command: 'expect', text: companionText.firstReply, seconds: 30 },
  { command: 'typeid', id: 'composer', text: companionText.ask },
  { command: 'tapid', text: 'send' },
  { command: 'expect', text: companionText.detail, seconds: 30 },
  { command: 'tree', name: 'approval' },
  { command: 'shot', name: 'approval' },
  { command: 'tapexact', text: 'Allow' },
  { command: 'expect', text: companionText.asked, seconds: 30 },
  { command: 'shot', name: 'thread' },
  // The token and the computer outlive the app.
  { command: 'terminate' },
  { command: 'launch' },
  { command: 'expect', text: companionText.title, seconds: 60 },
  { command: 'tapexact', text: 'New thread' },
  { command: 'expectid', text: 'message', seconds: 30 },
  { command: 'typeid', id: 'message', text: companionText.fresh },
  { command: 'shot', name: 'new-thread' },
  { command: 'tapid', text: 'create' },
  { command: 'expect', text: companionText.freshReply, seconds: 30 },
  { command: 'back' },
  { command: 'tab', text: 'Settings' },
  { command: 'expect', text: 'Harbor Mac', seconds: 30 },
  { command: 'shot', name: 'settings' },
]

let simulator: string | undefined
const notes: string[] = []
const control = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.method === 'GET' && url.pathname === '/script') return new Response(serializeSimulatorSteps(steps()))
    if (request.method === 'POST' && url.pathname === '/note') {
      const note = await request.text()
      notes.push(note)
      console.log(note)
      return new Response(null, { status: 204 })
    }
    const name = url.searchParams.get('name') ?? ''
    if (request.method === 'POST' && url.pathname === '/save' && /^[\w-]+\.(png|txt)$/u.test(name)) {
      const saved = await request.arrayBuffer()
      await Bun.write(join(artifacts, name), saved)
      // The log is the only thing at hand when a run fails, so the screen's words go there too.
      if (name.endsWith('.txt')) console.log(`--- ${name}\n${new TextDecoder().decode(saved).slice(0, 6000)}`)
      return new Response(null, { status: 204 })
    }
    return new Response(null, { status: 404 })
  },
})

try {
  const bundleId = await run(['/usr/libexec/PlistBuddy', '-c', 'Print CFBundleIdentifier', join(app, 'Info.plist')])
  const driver = { output: join(root, 'Driver'), projectName: 'CraftDriver', controlUrl: control.url.origin }
  prepareIosSimulatorDriver({ appName: 'Harness', bundleId, simulator: driver })
  generateXcodeProject(await resolveXcodegen(process.cwd()), driver.output)
  const types = JSON.parse(await run(['xcrun', 'simctl', 'list', 'devicetypes', '--json'])).devicetypes as Array<{ identifier: string, productFamily: string }>
  const phone = types.find(device => device.productFamily === 'iPhone')
  assert.ok(phone, 'An iPhone Simulator device type is required.')
  simulator = await run(['xcrun', 'simctl', 'create', 'Harness companion', phone.identifier])
  await run(['xcrun', 'simctl', 'bootstatus', simulator, '-b'])
  if (process.env.HARNESS_COLOR_SCHEME === 'dark') await run(['xcrun', 'simctl', 'ui', simulator, 'appearance', 'dark'])
  await run(['xcrun', 'simctl', 'install', simulator, app])
  await run(['xcodebuild', '-project', driver.projectName + '.xcodeproj', '-scheme', driver.projectName, '-destination', 'id=' + simulator,
    '-derivedDataPath', join(root, 'DerivedData'), '-parallel-testing-enabled', 'NO', '-collect-test-diagnostics', 'never', '-jobs', '2',
    'ONLY_ACTIVE_ARCH=YES', 'CODE_SIGNING_ALLOWED=NO', 'test'], driver.output)
  host.check()
  for (const name of ['welcome', 'pair', 'threads', 'approval', 'thread', 'new-thread', 'settings'])
    assert.ok((await Bun.file(join(artifacts, name + '.png')).stat()).size > 1024, 'Missing capture: ' + name)
  console.log('The iPhone app paired, approved work, came back after a restart, and started a thread')
}
catch (error) {
  console.log('Host:', host.describe())
  throw error
}
finally {
  control.stop(true)
  if (simulator) {
    await Bun.spawn(['xcrun', 'simctl', 'shutdown', simulator]).exited
    await Bun.spawn(['xcrun', 'simctl', 'delete', simulator]).exited
  }
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
