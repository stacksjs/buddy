import type { DriverConfig, ProviderEvent, ProviderInstance, StartTurnInput } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runConformance } from '../src/conformance'
import { MuseDriver } from '../src/muse'
import { museApprovalChoices } from '../src/muse-protocol'
import { resolveDriver } from '../src/registry'

let root: string
let binaryPath: string
let instances: ProviderInstance[]

/** Write a launcher, because the driver decides the process environment. */
function launcher(environment: Record<string, string> = {}): string {
  const path = join(root, `muse-${Object.keys(environment).join('-') || 'plain'}`)
  const values = Object.entries({ MUSE_LOG: join(root, 'log'), ...environment }).map(([name, value]) => `${name}='${value}'`).join(' ')
  writeFileSync(path, `#!/bin/sh\n${values} exec '${process.execPath}' '${join(import.meta.dir, 'fixtures/muse-cli.ts')}' "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

async function open(config: Partial<DriverConfig> = {}): Promise<ProviderInstance> {
  const instance = await MuseDriver.create({ workspacePath: root, binaryPath, ...config })
  instances.push(instance)
  return instance
}

const recording = (name: string): Promise<ProviderInstance> =>
  open({ binaryPath: launcher({ MUSE_RECORDING: join(import.meta.dir, `fixtures/muse/${name}.ndjson`) }), permissionMode: 'approval-required' })

async function collect(events: AsyncIterable<ProviderEvent>, onEvent?: (event: ProviderEvent) => unknown): Promise<ProviderEvent[]> {
  const seen: ProviderEvent[] = []
  for await (const event of events) {
    seen.push(event)
    await onEvent?.(event)
  }
  return seen
}

const script = (...steps: unknown[]): string => JSON.stringify(steps)
const done = { method: 'turn/completed', turnId: '$turn', terminal: 'completed' }
const text = (events: ProviderEvent[]): string => events.flatMap(event => event.type === 'assistant-delta' ? event.text : []).join('')
const find = <T extends ProviderEvent['type']>(events: ProviderEvent[], type: T): Array<Extract<ProviderEvent, { type: T }>> =>
  events.filter((event): event is Extract<ProviderEvent, { type: T }> => event.type === type)
const sent = (method?: string): any[] => readFileSync(join(root, 'log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  .filter(frame => method === undefined || frame.method === method)

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-muse-')))
  instances = []
  binaryPath = launcher()
})
afterEach(async () => {
  for (const instance of instances) await instance.stop()
  rmSync(root, { recursive: true, force: true })
})

describe('recorded Muse Code sessions', () => {
  it('runs two turns in one session and charges each turn only its own cost', async () => {
    const instance = await recording('multi-turn')
    const first = await collect(instance.startTurn({ text: 'one' }))
    expect(first[0]).toMatchObject({ type: 'session-bound' })
    expect(text(first)).not.toBe('')
    expect(first.at(-1)).toMatchObject({ type: 'turn-complete', tokensIn: 32352, tokensOut: 62, costMicros: 3248 })
    const second = await collect(instance.startTurn({ text: 'two' }))
    expect(find(second, 'session-bound')).toEqual([])
    expect(second.at(-1)).toMatchObject({ type: 'turn-complete', tokensIn: 32743, tokensOut: 26, costMicros: 120 })
    expect(sent().filter(frame => frame.unexpected)).toEqual([])
  })

  it('asks before a command runs and sends the chosen answer', async () => {
    const instance = await recording('permission')
    const events = await collect(instance.startTurn({ text: 'go' }), (event) => {
      if (event.type === 'approval-request') return instance.respondApproval(event.requestId, true)
    })
    const [approval, ...others] = find(events, 'approval-request')
    expect(others).toEqual([])
    expect(approval).toMatchObject({ toolName: 'bash', args: { command: 'touch muse-approved.txt' }, supportsFeedback: true })
    expect(approval!.choices!.map(({ decision, scope, label }) => [decision, scope, label])).toEqual([
      ['allowed', 'once', 'Allow once'],
      ['allowed', 'workspace', 'Always allow in this workspace: touch ...'],
      ['denied', 'once', 'Reject'],
    ])
    const [tool] = find(events, 'tool-call-begin')
    expect(tool).toMatchObject({ toolName: 'bash', args: { command: 'touch muse-approved.txt' } })
    expect(find(events, 'tool-call-end')).toEqual([{ type: 'tool-call-end', callId: tool!.callId, ok: true }])
    expect(text(events)).toBe('DONE')
    expect(events.at(-1)).toMatchObject({ type: 'turn-complete' })
    expect(sent('approval/decide')[0].params).toMatchObject({ choiceId: 'allow_once', requirementId: { sourceIndex: 0 } })
  })

  it('links a sub-agent to the call that started it', async () => {
    const instance = await recording('subagent-approval')
    const events = await collect(instance.startTurn({ text: 'go' }), (event) => {
      if (event.type === 'approval-request') return instance.respondApproval(event.requestId, true)
    })
    const spawn = find(events, 'tool-call-begin').find(event => event.toolName === 'subagent_spawn')
    const updates = find(events, 'subagent-update').map(event => event.update)
    expect(updates[0]).toMatchObject({ kind: 'started', title: expect.stringContaining('Your only task') })
    expect(updates.filter(update => update.kind === 'started')).toHaveLength(1)
    expect(updates.some(update => update.parentCallId === spawn!.callId)).toBe(true)
    expect(updates.at(-1)).toMatchObject({ kind: 'changed', status: 'completed' })
    expect(events.at(-1)).toMatchObject({ type: 'turn-complete' })
  })

  it('stops a running turn', async () => {
    const instance = await recording('subagent-interrupt')
    const events = await collect(instance.startTurn({ text: 'go' }), (event) => {
      if (event.type === 'tool-call-begin') void instance.interrupt()
    })
    expect(find(events, 'tool-call-end')).toMatchObject([{ ok: false }])
    expect(events.filter(event => event.type === 'turn-complete' || event.type === 'error')).toHaveLength(1)
    expect(sent().filter(frame => frame.unexpected)).toEqual([])
  })
})

describe('Muse Code sessions', () => {
  it('passes the shared driver conformance suite', async () => {
    expect(resolveDriver('muse')).toBe(MuseDriver)
    const report = await runConformance({
      ...MuseDriver,
      probe: config => MuseDriver.probe({ ...config, binaryPath }),
      create: config => MuseDriver.create({ ...config, binaryPath }),
    }, root)
    expect(report.cases.filter(check => !check.ok)).toEqual([])
  })

  it('starts each permission mode with the access it names', async () => {
    const start = async (config: Partial<DriverConfig>) => {
      writeFileSync(join(root, 'log'), '')
      await collect((await open(config)).startTurn({ text: 'hello' }))
      const { approvalMode, permissionProfile } = sent('session/start')[0].params
      return [sent()[0].args.slice(1), approvalMode, permissionProfile]
    }
    expect(await start({ permissionMode: 'approval-required' })).toEqual([['--trust-workspace'], 'promptUnmatched', ':ask-me'])
    expect(await start({ permissionMode: 'auto' })).toEqual([['--trust-workspace'], 'promptUnmatched', ':auto-review'])
    expect(await start({ permissionMode: 'full-access' })).toEqual([['--trust-workspace', '--disable-sandbox'], 'allowAll', ':unrestricted'])
    // The older automatic setting must not turn off Muse's sandbox.
    expect(await start({ autoApprove: true })).toEqual([['--trust-workspace'], 'promptUnmatched', ':ask-me'])
    expect(sent()[0].noAutoUpdate).toBe('1')
  })

  it('sends the model, effort, images, and MCP servers', async () => {
    const image = join(root, 'image.png')
    writeFileSync(image, 'pixels')
    const instance = await open({
      model: 'muse-one', reasoningEffort: 'low',
      binaryPath: launcher({ MUSE_CATALOG: JSON.stringify({ providerId: 'meta', models: [{ modelId: 'muse-two', providerId: 'meta', variants: ['low', 'high'], defaultReasoningEffort: 'high' }] }) }),
      mcpServers: [
        { name: 'local', type: 'stdio', command: 'tool', args: ['-x'], env: { KEY: 'value' } },
        { name: 'remote', type: 'http', url: 'https://example.test/mcp', headers: {} },
        { name: 'old', type: 'sse', url: 'https://example.test/sse', headers: {} },
      ],
    })
    await collect(instance.startTurn({ text: 'hello', acpImages: [{ path: image, mimeType: 'image/png' }] }))
    expect(sent('session/start')[0].params).toMatchObject({ workspaceRoot: root, modelId: 'muse-one', config: { mcpServers: {
      local: { transport: 'stdio', mode: 'optional', command: 'tool', args: ['-x'], env: { KEY: 'value' } },
      remote: { transport: 'streamableHttp', mode: 'optional', url: 'https://example.test/mcp' },
    } } })
    expect(Object.keys(sent('session/start')[0].params.config.mcpServers)).toEqual(['local', 'remote'])
    expect(sent('turn/start')[0].params).toMatchObject({ reasoningEffort: 'low', ifBusy: 'queue', input: [
      { type: 'text', text: 'hello' }, { type: 'image', base64Data: Buffer.from('pixels').toString('base64'), mediaType: 'image/png' },
    ] })
    await collect(instance.startTurn({ text: 'hello', modelSelection: { model: 'muse-two', effort: 'low' } }))
    await collect(instance.startTurn({ text: 'hello', modelSelection: { model: 'muse-two' } }))
    expect(sent('session/setModel').map(frame => frame.params.model)).toEqual([{ modelId: 'muse-two', providerId: 'meta' }])
    expect(sent('turn/start').slice(1).map(frame => frame.params.reasoningEffort)).toEqual(['low', 'high'])
  })

  it('reopens a saved conversation in the selected mode', async () => {
    const instance = await open({ permissionMode: 'approval-required' })
    const usage = (usd: number) => ({ method: 'session/tokenUsage', turnId: '$turn', usage: { inputTokens: 5, outputTokens: 1 }, cumulative: { cost: { usd } } })
    const events = await collect(instance.startTurn({ text: script(usage(2), usage(2.5), done), providerSessionId: 'saved', reportResumedSession: true }))
    expect(events[0]).toEqual({ type: 'session-bound', providerSessionId: 'saved' })
    // The two dollars spent before this process started are not charged again.
    expect(events.at(-1)).toMatchObject({ tokensIn: 10, tokensOut: 2, costMicros: 500_000 })
    expect(sent().slice(1).map(frame => frame.method)).toEqual(['initialize', 'initialized', 'session/resume', 'session/setApprovalMode', 'turn/start'])
    expect(sent('session/setApprovalMode')[0].params.mode).toBe('promptUnmatched')
  })

  it('reports a missing conversation before sending the message', async () => {
    for (const requireResume of [true, undefined]) {
      const events = await collect((await open()).startTurn({ text: 'hello', providerSessionId: 'gone', requireResume }))
      expect(events).toEqual([{ type: 'resume-unavailable' }])
    }
    expect(sent('session/start')).toEqual([])
    expect(sent('turn/start')).toEqual([])
  })

  it('explains a signed-out account and recovers after a crash', async () => {
    const instance = await open()
    const limited = await collect(instance.startTurn({ text: script({ method: 'turn/completed', turnId: '$turn', terminal: 'failed', error: { kind: 'quota', message: 'Limit reached.', quota: { limitKind: 'tierLimit', resetsAtMs: 1791465557000 } } }) }))
    expect(limited.at(-1)).toMatchObject({ type: 'error', usageLimit: { resetsAt: 1791465557000 } })
    const failed = await collect(instance.startTurn({ text: script({ method: 'turn/completed', turnId: '$turn', terminal: 'failed', error: { kind: 'authRequired', message: 'Not signed in.' } }) }))
    expect(failed.at(-1)).toEqual({ type: 'error', message: 'Not signed in. Run `muse login` on this host, then try again.' })
    const crashed = await collect(instance.startTurn({ text: script('exit') }))
    expect(crashed.filter(event => event.type === 'error')).toEqual([{ type: 'error', message: 'Muse Code exited (1).' }])
    expect((await collect(instance.startTurn({ text: 'hello', providerSessionId: 'saved' }))).at(-1)).toMatchObject({ type: 'turn-complete' })
  })

  it('follows turns Muse starts itself without ending early, and stops them too', async () => {
    const other = { method: 'turn/completed', turnId: 'native', terminal: 'completed' }
    const say = (itemId: string, message: string) => ({ method: 'item/completed', item: { itemId, kind: 'agentMessage', revision: 1, status: 'completed', text: message } })
    const instance = await open()
    const events = await collect(instance.startTurn({ text: script({ method: 'turn/started', turnId: 'native' }, say('a', 'First'), other, say('b', 'Second'), done) }))
    expect(text(events)).toBe('First\n\nSecond')
    expect(find(events, 'turn-complete')).toHaveLength(1)

    const stopped = await collect(instance.startTurn({ text: script({ method: 'turn/started', turnId: 'native' }, say('c', 'Working'),
      'await turn/interrupt', 'await turn/interrupt', { ...done, terminal: 'cancelled' }) }), (event) => {
      if (event.type === 'assistant-delta') void instance.interrupt()
    })
    expect(stopped.at(-1)).toMatchObject({ type: 'turn-complete' })
    const running = sent('turn/start').at(-1).params.commandId
    expect(sent('turn/interrupt').map(frame => frame.params.turnId)).toEqual(['native', running])
  })

  it('steers only a turn that is running', async () => {
    const instance = await open()
    expect(await instance.steer!('early')).toBe('rejected')
    const outcomes: unknown[] = []
    await collect(instance.startTurn({ text: script('await turn/steer', done) }), async (event) => {
      if (event.type === 'steering-ready') outcomes.push(await instance.steer!('also this'))
    })
    expect(outcomes).toEqual(['delivered'])
    expect(sent('turn/steer')[0].params).toMatchObject({ expectedTurnId: sent('turn/start')[0].params.commandId, input: [{ type: 'text', text: 'also this' }] })
  })

  it('asks for each step of an approval and passes on feedback', async () => {
    const step = (method: string, sourceIndex: number, extra = {}) => ({
      method, approvalId: 'ask', currentRequirementId: { approvalId: 'ask', sourceIndex }, ...extra,
      availableChoices: [
        { choiceId: 'yes', label: 'Allow once', decision: 'approved', scope: 'once' },
        { choiceId: 'no', label: 'Reject', decision: 'abort', scope: 'once', acceptsFeedback: true },
      ],
    })
    const steps = [step('approval/requested', 0, { toolName: 'bash', rawArgs: '{"command":"a | b"}' }), 'await approval/decide',
      step('approval/updated', 0), step('approval/updated', 1), 'await approval/decide', { method: 'approval/resolved', approvalId: 'ask' }, done]
    const instance = await open({ permissionMode: 'approval-required' })
    const events = await collect(instance.startTurn({ text: script(...steps) }), (event) => {
      if (event.type === 'approval-request') return instance.respondApproval(event.requestId, event.requestId.endsWith(':0'), 'Use c instead')
    })
    expect(find(events, 'approval-request').map(event => [event.requestId, event.args])).toEqual([['ask:0', { command: 'a | b' }], ['ask:1', { command: 'a | b' }]])
    expect(sent('approval/decide').map(({ params }) => [params.choiceId, params.requirementId.sourceIndex, params.feedback]))
      .toEqual([['yes', 0, undefined], ['no', 1, 'Use c instead']])

    // Sub-agents still ask in full-access mode.
    writeFileSync(join(root, 'log'), '')
    const quiet = await open({ permissionMode: 'full-access' })
    expect(find(await collect(quiet.startTurn({ text: script(steps[0], 'await approval/decide', done) })), 'approval-request')).toEqual([])
    expect(sent('approval/decide').map(({ params }) => params.choiceId)).toEqual(['yes'])
  })

  it('returns answers to questions and declines them', async () => {
    const question = { method: 'userInput/requested', userInputId: 'form', turnId: '$turn', questions: [
      { id: 'one', header: 'Color', question: 'Which?', options: [{ label: 'Red' }, { label: 'Blue' }], selection: { mode: 'single' } },
      { id: 'many', header: '', question: 'Which ones?', options: [{ label: 'A' }, { label: 'B' }], selection: { mode: 'multiple', maxSelections: 2 } },
      { id: 'free', header: '', question: 'Why?', options: [], selection: { mode: 'single' } },
    ] }
    const instance = await open()
    const events = await collect(instance.startTurn({ text: script(question, 'await userInput/answer', { method: 'userInput/settled', userInputId: 'form' }, done) }), (event) => {
      if (event.type === 'input-request') return instance.respondInput!(event.requestId, [
        { questionId: 'one', values: ['Green'] }, { questionId: 'many', values: ['A', 'B', 'not C'] }, { questionId: 'free', values: ['Because'] },
      ])
    })
    expect(find(events, 'input-request')[0]!.questions.map(({ kind, allowOther }) => [kind, allowOther])).toEqual([['choice', true], ['multiple', true], ['text', undefined]])
    expect(find(events, 'input-cancelled')).toEqual([])
    expect(sent('userInput/answer')[0].params.answers).toEqual([
      { questionId: 'one', freeText: 'Green' }, { questionId: 'many', selectedLabels: ['A', 'B'], note: 'not C' }, { questionId: 'free', freeText: 'Because' },
    ])
    await collect(instance.startTurn({ text: script(question, 'await userInput/cancel', done) }), (event) => {
      if (event.type === 'input-request') return instance.respondInput!(event.requestId, null)
    })
    expect(sent('userInput/cancel')).toHaveLength(1)
  })

  it('reports a sub-agent that finishes after the turn', async () => {
    const agent = (revision: number, status: string) => ({ method: 'item/updated', item: { itemId: 'task', kind: 'subagent', subagentId: 's', objective: 'Look', revision, status } })
    const late = Promise.withResolvers<unknown>()
    const input: StartTurnInput = {
      text: script(agent(1, 'inProgress'), done, agent(2, 'completed')),
      onBackgroundSubagent: async (session, event) => { late.resolve([session, event]); return true },
    }
    const events = await collect((await open()).startTurn(input))
    expect(find(events, 'subagent-update')).toHaveLength(1)
    const session = sent('session/start')[0].params.sessionId
    expect(await late.promise).toEqual([session, { type: 'subagent-update', update: { kind: 'changed', taskId: 'task', providerSessionId: session, title: 'Look', status: 'completed' } }])
  })

  const agent = (revision: number, status: string) => ({ method: 'item/updated', item: { itemId: 'task', kind: 'subagent', subagentId: 's', objective: 'Look', revision, status } })
  const childApproval = {
    method: 'approval/requested', approvalId: 'child', currentRequirementId: { approvalId: 'child', sourceIndex: 0 },
    toolName: 'bash', rawArgs: '{"command":"ls"}', subagentOrigin: { subagentId: 's' },
    availableChoices: [{ choiceId: 'yes', label: 'Allow once', decision: 'approved', scope: 'once' }, { choiceId: 'no', label: 'Reject', decision: 'abort', scope: 'once' }],
  }

  it('keeps the turn open until a sub-agent it outran has its answer', async () => {
    const instance = await open({ permissionMode: 'approval-required' })
    const events = await collect(instance.startTurn({
      text: script(agent(1, 'inProgress'), childApproval, done, 'await approval/decide', { method: 'approval/resolved', approvalId: 'child' }),
    }), async (event) => {
      if (event.type !== 'approval-request') return
      await Bun.sleep(30)
      await instance.respondApproval(event.requestId, true)
    })
    expect(events.map(event => event.type)).toEqual(['session-bound', 'steering-ready', 'subagent-update', 'approval-request', 'turn-complete'])
    expect(sent('approval/decide').map(({ params }) => params.choiceId)).toEqual(['yes'])
  })

  it('brings an approval raised between turns to the next one', async () => {
    const waiting = Promise.withResolvers<string | undefined>()
    const instance = await open({ permissionMode: 'approval-required' })
    await collect(instance.startTurn({
      text: script(agent(1, 'inProgress'), done, childApproval),
      onBackgroundSubagent: async (_session, event) => {
        if (event.type === 'subagent-update') waiting.resolve(event.update.summary)
        return true
      },
    }))
    expect(await waiting.promise).toBe('Waiting for approval to use bash. Send a message in the thread to answer it.')
    expect(sent('approval/decide')).toEqual([])
    const next = await collect(instance.startTurn({
      text: script('await approval/decide', { method: 'approval/resolved', approvalId: 'child' }, done),
    }), (event) => { if (event.type === 'approval-request') return instance.respondApproval(event.requestId, false) })
    expect(find(next, 'approval-request')).toMatchObject([{ requestId: 'child:0', toolName: 'bash' }])
    expect(sent('approval/decide').map(({ params }) => params.choiceId)).toEqual(['no'])
  })

  it.each([true, false])('follows the turn Muse starts when a sub-agent reports back (accepted: %s)', async (accepted) => {
    const reported: string[] = []
    const followed = Promise.withResolvers<ProviderEvent[]>()
    const instance = await open()
    await collect(instance.startTurn({
      text: script(agent(1, 'inProgress'), done, agent(2, 'completed'), { method: 'turn/started', turnId: 'wake' },
        { method: 'item/completed', item: { itemId: 'w', kind: 'agentMessage', revision: 1, status: 'completed', text: 'It found two.' } },
        { method: 'turn/completed', turnId: 'wake', terminal: 'completed' }),
      onBackgroundSubagent: async () => { await Bun.sleep(5); reported.push('update'); return true },
      onNativeSubagentContinuation: async (_session, taskId, events) => {
        reported.push(taskId)
        if (accepted) void collect(events).then(followed.resolve)
        else followed.resolve([])
        return accepted
      },
    }))
    const events = await followed.promise
    // The host learns that the task finished before it is asked to continue from it.
    expect(reported).toEqual(['update', 'task'])
    expect(text(events)).toBe(accepted ? 'It found two.' : '')
    if (accepted) expect(events.at(-1)).toMatchObject({ type: 'turn-complete' })
    expect((await collect(instance.startTurn({ text: 'hello' }))).at(-1)).toMatchObject({ type: 'turn-complete' })
  })

  it('compacts a saved conversation and says when there is nothing to compact', async () => {
    expect(await collect((await open()).compact!('saved'))).toEqual([{ type: 'turn-complete', tokensIn: 0, tokensOut: 0, costMicros: 0, contextCompacted: true }])
    expect(await collect((await open()).compact!('short'))).toEqual([{ type: 'error', message: 'Muse Code had nothing to compact (tooShort).' }])
    expect(await collect((await open()).compact!('gone'))).toEqual([{ type: 'resume-unavailable' }])
  })
})

describe('Muse Code setup', () => {
  it('lists models, and reports an empty catalog as signed out', async () => {
    const models = [
      { modelId: 'muse-spark-1.3', displayLabel: 'muse-spark-1.3', providerId: 'meta', isDefault: true, variants: ['low', 'high', 'invented'], defaultReasoningEffort: 'low' },
      { modelId: 'muse-other', displayLabel: 'Other', providerId: 'meta', isDefault: false, variants: 'unknown' },
      { modelId: 'elsewhere', displayLabel: 'Elsewhere', providerId: 'someone', isDefault: false },
    ]
    const ready = await MuseDriver.probe({ workspacePath: root, binaryPath: launcher({ MUSE_CATALOG: JSON.stringify({ providerId: 'meta', models }) }) }, { includeModels: true })
    expect(ready).toMatchObject({ status: 'ready', version: 'muse 1.4.4', models: [
      { id: 'muse-spark-1.3', name: 'Muse Spark 1.3', isDefault: true, reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' },
      { id: 'muse-other', name: 'Other', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high' },
    ] })
    expect(sent().find(frame => frame.args).args).toEqual(['serve', '--disable-shell', '--disable-write', '--no-session-log'])
    expect(await MuseDriver.probe({ workspacePath: root, binaryPath }, { includeModels: true })).toMatchObject({ status: 'unauthenticated', message: expect.stringContaining('muse login') })
    expect(await MuseDriver.probe({ workspacePath: root, binaryPath })).toMatchObject({ status: 'ready' })
    expect(await MuseDriver.probe({ workspacePath: root, binaryPath: join(root, 'missing') })).toMatchObject({ status: 'unavailable' })
  })

  it('shows only approval choices whose effect is known', () => {
    const choice = (choiceId: string, decision: string, scope: string) => ({ choiceId, label: choiceId, decision, scope })
    expect(museApprovalChoices([
      choice('rule', 'approvedPolicyAmendment', 'session'), choice('session', 'approvedForSession', 'session'),
      choice('mystery', 'approvedPolicyAmendment', 'galaxy'), choice('new', 'somethingNew', 'once'),
      choice('deny', 'denied', 'once'), choice('abort', 'abort', 'once'), choice('once', 'approved', 'once'),
    ]).map(({ id, decision, scope }) => [id, decision, scope])).toEqual([
      ['muse:session', 'allowed', 'session'], ['muse:once', 'allowed', 'once'], ['muse:deny', 'denied', 'once'], ['muse:abort', 'cancelled', 'once'],
    ])
  })
})
