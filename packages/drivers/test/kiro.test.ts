import type { ProviderEvent, ProviderInstance } from '../src/types'
import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runConformance } from '../src/conformance'
import { KiroDriver } from '../src/kiro'
import { kiroCliFixture } from './fixtures/kiro-cli'

function testCli() {
  const root = mkdtempSync(join(tmpdir(), 'harness-kiro-'))
  const binaryPath = join(root, 'kiro-cli')
  writeFileSync(binaryPath, `#!${process.execPath}\n${kiroCliFixture}`, { mode: 0o755 })
  const home = (name: string, account: unknown) => {
    const path = join(root, name)
    mkdirSync(path)
    writeFileSync(join(path, 'account.json'), JSON.stringify(account))
    return { binaryPath, home: path, workspacePath: root }
  }
  return { root, home, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

function calls(home: string) {
  const log = join(home, 'calls.jsonl')
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}

const available = {
  default_model: 'auto',
  models: [{ model_id: 'auto', model_name: 'Auto' }, { model_id: 'fixture-sonnet', model_name: 'Fixture Sonnet' }],
}

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const result: ProviderEvent[] = []
  for await (const event of events) result.push(event)
  return result
}

it.each([true, false])('negotiates inline Kiro image input (advertised: %s)', async (images) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, images })
  const instance = await KiroDriver.create(config)
  try {
    const path = join(cli.root, 'reference image.png')
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
    writeFileSync(path, bytes)
    const acpImages = [{ path, mimeType: 'image/png' }]
    expect((await collect(instance.startTurn({ text: '', acpImages }))).at(-1)?.type).toBe('turn-complete')
    const lastPrompt = () => calls(config.home).findLast(frame => frame.method === 'session/prompt')?.params.prompt
    expect(lastPrompt()).toEqual(images
      ? [{ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }]
      : [{ type: 'text', text: 'Attached files (host paths):\n- ' + JSON.stringify(path) }])
    if (images) {
      rmSync(path)
      expect((await collect(instance.startTurn({ text: 'Read this.', acpImages }))).at(-1))
        .toEqual({ type: 'error', message: 'An image attachment is unavailable. Attach it again and resend.' })
      expect(calls(config.home).filter(frame => frame.method === 'session/prompt')).toHaveLength(1)
    }
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

function heldSteeringTurn(instance: ProviderInstance) {
  const ready = Promise.withResolvers<void>()
  const completed = (async () => {
    const events: ProviderEvent[] = []
    for await (const event of instance.startTurn({ text: 'Hold for steering.' })) {
      events.push(event)
      if (event.type === 'steering-ready') ready.resolve()
    }
    return events
  })()
  return { ready: ready.promise, completed }
}

it('waits for Kiro to inject the queued message into the running turn', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, steering: 'wait' })
  const instance = await KiroDriver.create(config)
  try {
    expect(await instance.steer!('An idle steer')).toBe('rejected')
    const { ready, completed } = heldSteeringTurn(instance)
    await ready
    const delivery = instance.steer!('Use the fixture style.')
    expect(await instance.steer!('An overlapping steer')).toBe('rejected')
    expect(await Promise.race([delivery, Bun.sleep(200).then(() => 'pending')])).toBe('pending')
    writeFileSync(join(config.home, 'deliver-steer'), '')
    expect(await delivery).toBe('delivered')
    const events = await completed
    expect(events.flatMap(event => event.type === 'assistant-delta' ? [event.text] : []).join(''))
      .toBe('Steer received. [STEADY] Done. [STEER')
    const frames = calls(config.home)
    expect(frames.filter(entry => entry.method === '_session/steer').map(entry => entry.params))
      .toEqual([{ sessionId: 'kiro-native-fixture', message: 'Use the fixture style.' }])
    expect(frames.filter(entry => entry.method === 'session/prompt')).toHaveLength(1)
    expect(frames.filter(entry => entry.method === 'session/cancel')).toHaveLength(0)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it.each([
  ['early', 'delivered'],
  ['finished', 'rejected'],
  ['unsupported', 'rejected'],
  ['cleared', 'uncertain'],
  ['lost', 'uncertain'],
])('classifies the Kiro %s steering outcome as %s', async (steering, expected) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, steering })
  const instance = await KiroDriver.create(config)
  try {
    const { ready, completed } = heldSteeringTurn(instance)
    await ready
    expect(await instance.steer!('Prefer the simpler result.')).toBe<unknown>(expected)
    expect((await completed).at(-1)?.type).toBe(steering === 'lost' ? 'error' : 'turn-complete')
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('keeps Stop independent of an unread Kiro steer', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, steering: 'wait' })
  const instance = await KiroDriver.create(config)
  try {
    const { ready, completed } = heldSteeringTurn(instance)
    await ready
    const delivery = instance.steer!('Wait for the next step.')
    await instance.interrupt()
    expect(await delivery).toBe('uncertain')
    expect((await completed).at(-1)?.type).toBe('turn-complete')
    expect(calls(config.home).filter(entry => entry.method === 'session/cancel')).toHaveLength(1)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

async function waitForPrompt(home: string, text: string): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (calls(home).some(entry => entry.method === 'session/prompt' && entry.params.prompt[0]?.text === text)) return
    await Bun.sleep(25)
  }
  throw new Error('The fixture did not receive the prompt.')
}

it('delivers an early Stop after Kiro starts and waits for cancellation before the next prompt', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create(config)
  try {
    const active = collect(instance.startTurn({ text: 'Hold before activity.' }))
    await waitForPrompt(config.home, 'Hold before activity.')
    const cancelling = instance.interrupt()
    const continuation = collect(instance.startTurn({ text: 'Continue after Stop.', providerSessionId: 'kiro-native-fixture' }))
    writeFileSync(join(config.home, 'start-prompt'), '')
    await cancelling
    expect((await active).at(-1)?.type).toBe('turn-complete')
    expect(await continuation).toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    const sequence = calls(config.home).map(entry => typeof entry === 'string' ? entry : entry.method)
      .filter(method => ['session/prompt', 'prompt-started', 'session/cancel', 'prompt-cancelled'].includes(method))
    expect(sequence).toEqual(['session/prompt', 'prompt-started', 'session/cancel', 'prompt-cancelled', 'session/prompt'])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('reopens the same Kiro conversation when an aborted prompt never becomes active', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create(config)
  try {
    const active = collect(instance.startTurn({ text: 'Hold without activity.' }))
    await waitForPrompt(config.home, 'Hold without activity.')
    await instance.interrupt()
    expect(await active).toMatchObject([{ type: 'session-bound', providerSessionId: 'kiro-native-fixture' }])
    expect(await collect(instance.startTurn({ text: 'Continue after Stop.', providerSessionId: 'kiro-native-fixture' })))
      .toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    expect(calls(config.home).filter(entry => entry.method === 'session/cancel')).toHaveLength(0)
    expect(calls(config.home).filter(entry => entry.method === 'session/load')).toHaveLength(1)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
}, 10_000)

it.each(['close', 'second Stop'])('does not launch a queued continuation after %s', async (action) => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create(config)
  try {
    const active = collect(instance.startTurn({ text: 'Hold before activity.' }))
    await waitForPrompt(config.home, 'Hold before activity.')
    const cancelling = instance.interrupt()
    const continuation = collect(instance.startTurn({ text: 'Do not launch.', providerSessionId: 'kiro-native-fixture' }))
    if (action === 'close') await instance.stop()
    else {
      const stopped = instance.interrupt()
      writeFileSync(join(config.home, 'start-prompt'), '')
      await stopped
    }
    await cancelling
    await active
    expect(await continuation).toEqual([])
    expect(calls(config.home).filter(entry => entry.method === 'session/prompt')).toHaveLength(1)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('uses native Kiro status and skips model discovery for an unconfirmed login', async () => {
  const cli = testCli()
  try {
    const ready = cli.home('ready', available)
    const out = cli.home('signed-out', 'signed-out')
    const broken = cli.home('broken', 'broken')
    const probe = await KiroDriver.probe(ready, { includeModels: true })
    expect(probe).toMatchObject({
      status: 'ready',
      models: [{ id: 'default', name: 'Auto', isDefault: true }, { id: 'fixture-sonnet', name: 'Fixture Sonnet', isDefault: false }],
    })
    expect(JSON.stringify(probe)).not.toContain('fixture@example.invalid')
    expect(await KiroDriver.probe(out, { includeModels: true })).toMatchObject({ status: 'unauthenticated' })
    expect(await KiroDriver.probe(broken, { includeModels: true })).toMatchObject({ status: 'failed' })
    expect(calls(out.home)).toEqual(['--version', 'whoami --format json'])
    expect(calls(broken.home)).toEqual(['--version', 'whoami --format json'])
    expect(await KiroDriver.probe({ ...ready, binaryPath: join(cli.root, 'missing') })).toMatchObject({ status: 'unavailable' })
  }
  finally { cli.cleanup() }
})

it('discovers account agents without a session and preserves the model when switching agents', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, reasoning: 'accept', agents: [
    { value: 'kiro_default', name: 'Default agent' },
    { value: 'workspace-notes', name: 'Notes assistant', description: 'Summarizes notes.' },
    { value: 'workspace-notes', name: 'Duplicate' },
    { value: '', name: 'Invalid' },
  ] })
  const instance = await KiroDriver.create(config)
  try {
    expect((await KiroDriver.probe(config, { includeModels: true })).agents).toEqual([
      { id: 'kiro_default', label: 'Default agent', isDefault: true },
      { id: 'workspace-notes', label: 'Notes assistant', description: 'Summarizes notes.' },
    ])
    expect(calls(config.home).filter(frame => frame.method).map(frame => frame.method))
      .toEqual(['initialize', '_kiro/config/template'])
    for (const agent of ['workspace-notes', 'removed-agent', 'kiro_default']) {
      const events = await collect(instance.startTurn({ text: agent, modelSelection: { model: 'default', agent } }))
      expect(events.at(-1)?.type).toBe('turn-complete')
    }
    expect(calls(config.home).filter(frame => frame.method === 'session/set_config_option')
      .map(frame => [frame.params.configId, frame.params.value])).toEqual([
      ['autopilot', 'off'], ['mode', 'workspace-notes'], ['model', 'auto'], ['mode', 'kiro_default'], ['model', 'auto'],
    ])
    expect(calls(config.home).filter(frame => frame.method === 'session/new')).toHaveLength(1)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('keeps Identity Center account setup out of the transcript and preserves ordinary tools', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, cloudConfig: true })
  const instance = await KiroDriver.create(config)
  try {
    expect(await collect(instance.startTurn({ text: 'read the fixture' }))).toEqual([
      { type: 'session-bound', providerSessionId: 'kiro-native-fixture' },
      { type: 'tool-call-begin', callId: 'fixture-tool', toolName: 'Read fixture', args: {} },
      { type: 'tool-call-end', callId: 'fixture-tool', ok: true },
      { type: 'assistant-delta', text: 'ok' },
      { type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0 },
    ])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('forks at the selected Kiro response and ignores late native history replay', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, fork: true })
  const source = await KiroDriver.create(config)
  const fork = await KiroDriver.create(config)
  const reopened = await KiroDriver.create(config)
  try {
    const first = await collect(source.startTurn({ text: 'First prompt' }))
    const second = await collect(source.startTurn({ text: 'Later prompt' }))
    expect(first.at(-1)).toMatchObject({ type: 'turn-complete', providerTurnId: 'kiro-native-fixture-turn-1' })
    expect(second.map(event => event.type)).toEqual(['assistant-delta', 'turn-complete'])
    expect(second.at(-1)).toMatchObject({ type: 'turn-complete', providerTurnId: 'kiro-native-fixture-turn-2' })
    const target = { providerSessionId: 'kiro-native-fixture', providerTurnId: 'kiro-native-fixture-turn-1', prompt: 'First prompt', response: 'ok' }
    expect(await fork.fork!(target)).toEqual({ providerSessionId: 'kiro-native-fork' })
    const continuation = await collect(reopened.startTurn({ text: 'Recall fork context.', providerSessionId: 'kiro-native-fork', requireResume: true }))
    expect(continuation).toMatchObject([
      { type: 'assistant-delta', text: 'Native history: First prompt' },
      { type: 'turn-complete', providerTurnId: 'kiro-native-fork-turn-2' },
    ])
    const frames = calls(config.home)
    expect(frames.find(entry => entry.method === 'session/fork').params).toEqual({
      sessionId: target.providerSessionId,
      cwd: config.workspacePath,
      mcpServers: [],
      _meta: { kiro: { messageId: target.providerTurnId } },
    })
    expect(frames.filter(entry => entry.method === 'session/new')).toHaveLength(1)
  }
  finally {
    await Promise.all([source.stop(), fork.stop(), reopened.stop()])
    cli.cleanup()
  }
})

it('uses portable history when Kiro does not advertise the message boundary', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const fork = await KiroDriver.create(config)
  try {
    expect(await fork.fork!({ providerSessionId: 'kiro-native-fixture', providerTurnId: 'unavailable', prompt: 'Earlier', response: 'ok' })).toBeNull()
    expect(calls(config.home).some(entry => entry.method === 'session/fork')).toBe(false)
  }
  finally {
    await fork.stop()
    cli.cleanup()
  }
})

it('lists reasoning for known non-default models only', async () => {
  const cli = testCli()
  try {
    const config = cli.home('account', {
      ...available,
      default_model: 'claude-sonnet-4.6',
      models: [
        { model_id: 'claude-sonnet-4.6' },
        { model_id: 'claude-opus-5.5' },
        { model_id: 'future-model' },
      ],
    })
    expect((await KiroDriver.probe(config, { includeModels: true })).models).toMatchObject([
      { id: 'default', isDefault: true, reasoningEfforts: [] },
      { id: 'claude-opus-5.5', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'medium' },
      { id: 'future-model', reasoningEfforts: [] },
    ])
  }
  finally { cli.cleanup() }
})

it.each(['accept', 'reject'])('honors Kiro model advertisements when they %s reasoning changes', async (reasoning) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, default_model: 'account-default', reasoning })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = 'kiro-native-fixture'
    const selections = [
      { model: 'claude-opus-5.5', effort: 'high' },
      { model: 'claude-sonnet-4.6', effort: 'low' },
      { model: 'default' },
    ]
    for (const modelSelection of selections) {
      const events = await collect(instance.startTurn({ text: 'Continue', modelSelection, providerSessionId }))
      expect(events.at(-1)?.type).toBe('turn-complete')
    }
    const frames = calls(config.home)
    expect(frames.filter(entry => entry.method === 'session/set_config_option' || entry.method === 'session/prompt')
      .map(entry => entry.method === 'session/prompt' ? entry.params.sessionId : [entry.params.configId, entry.params.value])).toEqual([
      ['autopilot', 'off'], ['model', 'claude-opus-5.5'], ['effortLevel', 'high'], providerSessionId,
      ['model', 'claude-sonnet-4.6'], providerSessionId,
      ['model', 'account-default'], providerSessionId,
    ])
    expect(frames.filter(entry => entry.method === 'session/load')).toHaveLength(1)
    expect(frames.filter(entry => entry.method === 'session/new')).toHaveLength(0)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it.each(['confirmed', 'missing', 'different'] as const)('requires the original ACP conversation during restart (%s)', async (scenario) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, ...(scenario === 'different' ? { loadAs: 'another-account-thread' } : {}) })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = scenario === 'missing' ? 'missing-thread' : 'kiro-native-fixture'
    const events = await collect(instance.startTurn({
      text: 'Continue the confirmed conversation.', providerSessionId, requireResume: true, restartContinuation: true,
    }))
    const frames = calls(config.home)
    expect(frames.find(entry => entry.method === 'session/load')?.params.sessionId).toBe(providerSessionId)
    expect(frames.some(entry => entry.method === 'session/new')).toBe(false)
    const prompts = frames.filter(entry => entry.method === 'session/prompt')
    if (scenario === 'confirmed') {
      expect(events).toContainEqual({ type: 'session-bound', providerSessionId })
      expect(events.at(-1)?.type).toBe('turn-complete')
      expect(prompts.map(entry => entry.params.sessionId)).toEqual([providerSessionId])
    }
    else {
      expect(events).toEqual([{ type: 'resume-unavailable' }])
      expect(prompts).toEqual([])
    }
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
}, 30_000)

it('uses the selected model and supervised posture and resumes without repeating history', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create({ ...config, model: 'fixture-sonnet' })
  const resumed = await KiroDriver.create({ ...config, model: 'fixture-sonnet' })
  try {
    const events: ProviderEvent[] = []
    for await (const event of instance.startTurn({ text: 'approve once' })) {
      events.push(event)
      if (event.type === 'approval-request') {
        expect(event.choices?.map(choice => choice.id)).toEqual(['acp:once', 'cancel'])
        await instance.respondApproval(event.requestId, true)
      }
    }
    expect(events.map(event => event.type)).toEqual(['session-bound', 'approval-request', 'assistant-delta', 'turn-complete'])
    expect(events[2]).toEqual({ type: 'assistant-delta', text: 'once' })
    const continued = []
    for await (const event of resumed.startTurn({ text: 'continue', providerSessionId: 'kiro-native-fixture', requireResume: true }))
      continued.push(event)
    expect(continued).toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    const requests = calls(config.home)
    expect(requests).toContain('acp --agent-engine=v3 --auth-method=cli')
    expect(requests.filter(entry => entry.method === 'session/new')).toHaveLength(1)
    expect(requests.filter(entry => entry.method === 'session/set_config_option').map(({ params }) => [params.configId, params.value]))
      .toEqual([['autopilot', 'off'], ['model', 'fixture-sonnet'], ['autopilot', 'off'], ['model', 'fixture-sonnet']])
  }
  finally {
    await instance.stop()
    await resumed.stop()
    cli.cleanup()
  }
})

it('never grants a persistent Kiro permission automatically', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create({ ...config, autoApprove: true })
  try {
    const events: ProviderEvent[] = []
    for await (const event of instance.startTurn({ text: 'approve with only a persistent choice' })) {
      events.push(event)
      if (event.type === 'approval-request') {
        expect(event.choices).toMatchObject([{ id: 'acp:remember', scope: 'always' }, { id: 'cancel' }])
        await instance.respondApproval(event.requestId, false)
      }
    }
    expect(events).toContainEqual({ type: 'assistant-delta', text: 'cancelled' })
    expect(calls(config.home).filter(entry => entry.method === 'session/set_config_option').map(({ params }) => [params.configId, params.value]))
      .toEqual([['autopilot', 'on']])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('passes driver conformance through the scripted Kiro transport', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  try {
    const report = await runConformance({
      ...KiroDriver,
      probe: options => KiroDriver.probe({ ...options, ...config }),
      create: options => KiroDriver.create({ ...options, ...config }),
    }, cli.root)
    expect(report.cases.filter(test => !test.ok)).toEqual([])
    expect(report.passed).toBe(true)
  }
  finally { cli.cleanup() }
})

it('ends the turn if the executable disappears after discovery', async () => {
  const cli = testCli()
  const config = cli.home('account', available)
  const instance = await KiroDriver.create(config)
  try {
    rmSync(config.binaryPath)
    const events = []
    for await (const event of instance.startTurn({ text: 'continue' })) events.push(event)
    expect(events).toEqual([{ type: 'error', message: `Could not start ${config.binaryPath}.` }])
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('compacts the loaded Kiro conversation and keeps its next prompt in the same session', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, compaction: 'confirmed' })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = 'kiro-native-fixture'
    expect(await collect(instance.compact!(providerSessionId))).toEqual([
      { type: 'turn-complete', contextCompacted: true, tokensIn: 0, tokensOut: 0, costMicros: 0 },
    ])
    expect(await collect(instance.startTurn({ text: 'continue', providerSessionId })))
      .toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    const frames = calls(config.home).filter(entry => entry.method)
    expect(frames.map(entry => entry.method)).toEqual([
      'initialize', 'session/load', '_kiro/session/compact', 'session/set_config_option', 'session/prompt',
    ])
    expect(frames[2].params).toEqual({ sessionId: providerSessionId })
    expect(frames[4].params.sessionId).toBe(providerSessionId)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it.each([
  { name: 'missing advertisement', mode: undefined, id: 'kiro-native-fixture', result: 'error', requested: false },
  { name: 'negative confirmation', mode: 'refused', id: 'kiro-native-fixture', result: 'error', requested: true },
  { name: 'missing native conversation', mode: 'confirmed', id: 'expired', result: 'resume-unavailable', requested: false },
])('does not claim compaction with $name', async ({ mode, id, result, requested }) => {
  const cli = testCli()
  const config = cli.home('account', { ...available, compaction: mode })
  const instance = await KiroDriver.create(config)
  try {
    expect(await collect(instance.compact!(id))).toMatchObject([{ type: result }])
    const methods = calls(config.home).flatMap(entry => entry.method ? [entry.method] : [])
    expect(methods.includes('_kiro/session/compact')).toBe(requested)
    expect(methods).not.toContain('session/new')
    expect(methods).not.toContain('session/prompt')
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})

it('stops an unconfirmed compaction and can reopen the same native conversation', async () => {
  const cli = testCli()
  const config = cli.home('account', { ...available, compaction: 'wait' })
  const instance = await KiroDriver.create(config)
  try {
    const providerSessionId = 'kiro-native-fixture'
    const events = collect(instance.compact!(providerSessionId))
    let started = false
    for (let tries = 0; tries < 100 && !started; tries++) {
      await Bun.sleep(20)
      started = calls(config.home).some(entry => entry.method === '_kiro/session/compact')
    }
    expect(started).toBe(true)
    await instance.interrupt()
    expect(await events).toEqual([])
    expect(await collect(instance.startTurn({ text: 'continue', providerSessionId })))
      .toMatchObject([{ type: 'assistant-delta', text: 'ok' }, { type: 'turn-complete' }])
    expect(calls(config.home).filter(entry => entry.method === 'session/load')).toHaveLength(2)
  }
  finally {
    await instance.stop()
    cli.cleanup()
  }
})
