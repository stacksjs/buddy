import { expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { piEnvironment, probePi } from '../src/pi-discovery'
import { PiConnection } from '../src/pi-rpc'

const fixtures = String.raw`
  import { existsSync, readFileSync } from 'node:fs'
  import { join } from 'node:path'
  import { createInterface } from 'node:readline'
  const args = process.argv.slice(2)
  const path = join(process.env.PI_CODING_AGENT_DIR, 'catalog.json')
  const config = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  if (args.includes('--version')) {
    console.log(config.version ?? '0.84.3')
    process.exit(0)
  }
  if (!args.includes('--offline') || !args.includes('--no-session') || !args.includes('rpc')) process.exit(5)
  if (config.requireTrust && !args.includes('--no-approve')) process.exit(4)
  const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
  const response = (req, data, options) => emit({ type: 'response', command: req.type, id: req.id, success: true, data, ...options })
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line)
    switch (req.type) {
      case 'get_state':
        response(req, { model: config.models?.[0], thinkingLevel: 'high' })
        break
      case 'get_available_models':
        response(req, { models: config.models ?? [] })
        break
      case 'ordered': {
        response(req, 'wrong command', { command: 'old' })
        console.log('extension diagnostic')
        const frame = Buffer.from(JSON.stringify({ type: 'message_update', delta: 'a🪴b\u2028c' }) + '\r\n')
        const split = frame.indexOf(Buffer.from('🪴')) + 2
        process.stdout.write(frame.subarray(0, split))
        await new Promise(resolve => setTimeout(resolve, 10))
        process.stdout.write(frame.subarray(split))
        response(req, 'matched')
        break
      }
      case 'reject':
        response(req, null, { success: false, error: 'secret-fixture-value' })
        break
      case 'exit':
        process.exit(7)
    }
  }
`

function testCli() {
  const workspacePath = mkdtempSync(join(tmpdir(), 'harness-pi-'))
  const binary = join(workspacePath, 'pi cli')
  writeFileSync(binary, `#!${process.execPath}\n${fixtures}`, { mode: 0o755 })
  const account = (home: string, data: unknown) => {
    const dir = join(workspacePath, home)
    mkdirSync(dir)
    writeFileSync(join(dir, 'catalog.json'), JSON.stringify(data))
    return { workspacePath, binaryPath: './pi cli', home }
  }
  return { workspacePath, binary, account, cleanup: () => rmSync(workspacePath, { recursive: true, force: true }) }
}

it('correlates requests across chunk boundaries and keeps Pi events in order', async () => {
  const cli = testCli()
  const config = cli.account('account', {})
  const events: unknown[] = []
  const connection = new PiConnection({
    binary: cli.binary,
    args: ['--mode', 'rpc', '--no-session', '--offline'],
    cwd: cli.workspacePath,
    env: piEnvironment(config),
    onEvent: event => events.push(event),
  })
  try {
    expect(await Promise.all([
      connection.request('ordered', {}, 500),
      connection.request('get_available_models', {}, 500),
    ])).toEqual(['matched', { models: [] }])
    expect(events).toEqual([{ type: 'message_update', delta: 'a🪴b\u2028c' }])
    await expect(connection.request('reject')).rejects.toThrow(/^Pi rejected reject\.$/)
    connection.waitForInput(true)
    const interactive = connection.request('ignored', {}, 20, true).catch(error => error.message)
    await expect(connection.request('ignored', {}, 20)).rejects.toThrow('in time')
    expect(await Promise.race([interactive, Promise.resolve('pending')])).toBe('pending')
    connection.waitForInput(false)
    expect(await interactive).toBe('Pi did not answer ignored in time.')
    const pending = connection.request('ignored')
    const exit = connection.request('exit')
    const results = await Promise.allSettled([pending, exit])
    expect(results.map(result => result.status === 'rejected' && result.reason.message)).toEqual([
      'Pi exited with code 7.',
      'Pi exited with code 7.',
    ])
    await expect(connection.request('get_state')).rejects.toThrow('exited')
  }
  finally {
    await connection.close()
    cli.cleanup()
  }
})

it('uses each Pi account directory for offline discovery and maps only the reported capabilities', async () => {
  const cli = testCli()
  const nativeModel = { provider: 'custom', id: 'nested/model', name: 'Work model', reasoning: true }
  const config = cli.account('work', {
    requireTrust: true,
    models: [
      { ...nativeModel, thinkingLevelMap: { high: null, xhigh: 'top' }, serviceTiers: [{ id: 'priority', name: 'Fast' }] },
      { ...nativeModel, name: 'Duplicate' },
      { provider: 'other', id: 'standard', reasoning: false },
    ],
  })
  const empty = cli.account('empty', {})
  const old = cli.account('old', { version: '0.84.2' })
  const broken = cli.account('broken', { models: [{ id: 'missing-provider' }] })
  try {
    expect(piEnvironment(config, { HOME: 'host-home', PI_CODING_AGENT_DIR: 'previous' })).toEqual({
      HOME: 'host-home',
      PI_CODING_AGENT_DIR: join(cli.workspacePath, 'work'),
    })
    const [available, signedOut, outdated, fallback, absent] = await Promise.all([
      probePi(config),
      probePi(empty),
      probePi(old),
      probePi(broken),
      probePi({ ...config, binaryPath: './missing' }),
    ])
    expect(available).toMatchObject({ status: 'ready', version: '0.84.3', binaryPath: cli.binary })
    expect(available.models).toEqual([
      { id: 'default', name: 'Pi default', isDefault: true, reasoningEfforts: [], speedTiers: [] },
      {
        id: 'custom/nested/model',
        name: 'Work model',
        isDefault: false,
        reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'xhigh'],
        defaultReasoningEffort: 'xhigh',
        speedTiers: [{ id: 'default', name: 'Standard' }, { id: 'priority', name: 'Fast' }],
        defaultSpeedTier: 'default',
      },
      { id: 'other/standard', name: 'other/standard', isDefault: false, reasoningEfforts: [], speedTiers: [] },
    ])
    expect((await probePi(config, { includeModels: false })).models).toBeUndefined()
    expect(signedOut).toMatchObject({ status: 'unauthenticated', models: [{ id: 'default' }] })
    expect(signedOut.message).toContain('/login')
    expect(outdated).toMatchObject({ status: 'failed', message: 'Update Pi to 0.84.3 or newer.' })
    expect(fallback).toMatchObject({ status: 'ready', models: [{ id: 'default' }] })
    expect(absent.status).toBe('unavailable')
  }
  finally {
    cli.cleanup()
  }
})
