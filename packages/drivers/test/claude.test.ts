import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { DriverKind } from '@harness/contract'
import type { ProviderEvent } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeInstance, claudeAuthStatus, claudeModels, claudeProbeFailure, claudeProbeTimeoutMs, translate } from '../src/claude'
import { driverKinds, resolveDriver } from '../src/registry'

describe('Claude account detection', () => {
  it('only treats an explicit lack of credentials as signed out', () => {
    expect(claudeAuthStatus({ apiProvider: 'firstParty', tokenSource: 'none', apiKeySource: 'none' })).toBe('unauthenticated')
    expect(claudeAuthStatus({ tokenSource: 'none', apiKeySource: 'environment' })).toBe('authenticated')
    expect(claudeAuthStatus({ tokenSource: 'none', subscriptionType: 'pro' })).toBe('authenticated')
    expect(claudeAuthStatus({ apiProvider: 'bedrock', tokenSource: 'none' })).toBe('authenticated')
  })
})

describe('Claude account check failures', () => {
  it('separates a missing runtime from a check that ran out of time', () => {
    expect(claudeProbeFailure(new Error('spawn /opt/claude ENOENT'), false))
      .toEqual({ status: 'unavailable', message: 'Claude Code executable was not found.' })
    expect(claudeProbeFailure(new Error('command not found: claude'), false))
      .toEqual({ status: 'unavailable', message: 'Claude Code executable was not found.' })

    // The deadline wins over whatever the abort made the SDK throw, and the
    // sentence states the bound the probe actually applied.
    const timedOut = claudeProbeFailure(new Error('aborted'), true)
    expect(timedOut).toEqual({
      status: 'failed',
      message: `Claude Code did not report account status within ${claudeProbeTimeoutMs / 1000} seconds.`,
    })
    expect(timedOut.message).toContain('25 seconds')

    expect(claudeProbeFailure(new Error('the model refused'), false))
      .toEqual({ status: 'failed', message: 'Claude Code failed to initialize while checking account status.' })
    expect(claudeProbeFailure('not an error at all', false).status).toBe('failed')
  })

  it('names no path, because the catalog carries none', () => {
    for (const result of [
      claudeProbeFailure(new Error('spawn /Users/someone/bin/claude ENOENT'), false),
      claudeProbeFailure(new Error('/Users/someone/.claude is unreadable'), false),
      claudeProbeFailure(new Error('/Users/someone/bin/claude hung'), true),
    ]) expect(result.message).not.toInclude('/Users/someone')
  })

  it('reports a binary that is not there, through the real SDK', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'harness-claude-missing-')))
    try {
      const probe = await resolveDriver('claude')!.probe({ workspacePath: dir, binaryPath: join(dir, 'no-such-claude') })
      expect(probe).toEqual({ status: 'unavailable', message: 'Claude Code executable was not found.' })
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

/**
 * Every driver ships a recorded-transcript fake so its bugs are reproducible
 * without the real CLI installed (PLAN.md §13). These are the SDK message
 * shapes taken from `@anthropic-ai/claude-agent-sdk`'s own type definitions.
 */
function streamDelta(text: string): SDKMessage {
  return {
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    parent_tool_use_id: null,
    uuid: '00000000-0000-0000-0000-000000000001',
    session_id: 'sess_abc',
  } as unknown as SDKMessage
}

function assistantWithToolUse(id: string, name: string, input: unknown): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name, input }] },
    parent_tool_use_id: null,
    uuid: '00000000-0000-0000-0000-000000000002',
    session_id: 'sess_abc',
  } as unknown as SDKMessage
}

function toolResult(toolUseId: string, isError: boolean): SDKMessage {
  return {
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError }] },
    parent_tool_use_id: null,
    uuid: '00000000-0000-0000-0000-000000000003',
    session_id: 'sess_abc',
  } as unknown as SDKMessage
}

function successResult(costUsd: number, tokensIn = 10, tokensOut = 20): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    total_cost_usd: costUsd,
    usage: { input_tokens: tokensIn, output_tokens: tokensOut },
    uuid: '00000000-0000-0000-0000-000000000004',
    session_id: 'sess_abc',
  } as unknown as SDKMessage
}

it('runs each turn with the model and effort chosen for it', async () => {
  const asked: unknown[] = []
  const instance = new ClaudeInstance({ workspacePath: tmpdir(), model: 'sonnet', reasoningEffort: 'low' }, ({ options }) => {
    asked.push([options?.model, options?.effort])
    return { async *[Symbol.asyncIterator]() { yield successResult(1) }, close() {} } as unknown as Query
  })
  for (const modelSelection of [undefined, { model: 'default', effort: 'max' }, { model: 'haiku' }])
    for await (const _ of instance.startTurn({ text: 'hi', modelSelection })) void _
  expect(asked).toEqual([['sonnet', 'low'], ['default', 'max'], ['haiku', undefined]])
})

it('lists the models Claude reports with the efforts each one accepts', () => {
  expect(claudeModels([
    { value: 'default', displayName: 'Default (recommended)', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'max'] },
    { value: 'haiku', displayName: 'Haiku', description: '' },
  ])).toEqual([
    { id: 'default', name: 'Default (recommended)', isDefault: true, reasoningEfforts: ['low', 'max'], speedTiers: [] },
    { id: 'haiku', name: 'Haiku', isDefault: false, reasoningEfforts: [], speedTiers: [] },
  ])
})

it.each([true, false])('runs Claude’s native command with completion confirmation set to %s', async confirmed => {
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, ({ prompt, options }) => {
    expect(prompt).toBe('/compact')
    expect(options?.resume).toBe('sess_abc')
    return {
      async *[Symbol.asyncIterator]() {
        yield streamDelta('Compaction summary should not become a reply.')
        if (confirmed) yield { type: 'system', subtype: 'compact_boundary', session_id: 'sess_abc' }
        yield successResult(1, 2, 0)
      },
      close() {},
    } as unknown as Query
  })
  const events = []
  for await (const event of instance.compact('sess_abc')) events.push(event)
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject(confirmed
    ? { type: 'turn-complete', contextCompacted: true }
    : { type: 'error', message: 'Claude Code finished without confirming context compaction.' })
})

it.each([[undefined, 0], ['ephemeral_5m_input_tokens', 5], ['ephemeral_1h_input_tokens', 60]] as const)(
  'takes Claude context occupancy from the last root inference with cache field %s', async (cacheField, ttlMinutes) => {
  const rootUsage = { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 30 }
  const assistant = (model: string, usage: object, parentId: string | null) => ({
    type: 'assistant', session_id: 'sess_abc', parent_tool_use_id: parentId, message: { content: [], model, usage },
  })
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, () => ({
    async *[Symbol.asyncIterator]() {
      yield assistant('root-model', { input_tokens: 5, output_tokens: 1 }, null)
      yield assistant('root-model', {
        input_tokens: 9000,
        iterations: [{ type: 'message', ...rootUsage }],
        ...(cacheField ? { cache_creation: { [cacheField]: 30 } } : {}),
      }, null)
      yield assistant('child-model', { input_tokens: 20000, output_tokens: 1000 }, 'worker')
      yield { ...successResult(0, 90, 150), modelUsage: { 'root-model': { contextWindow: 32000 }, 'child-model': { contextWindow: 128000 } } }
    },
    close() {},
  }) as unknown as Query)
  const events = []
  const before = Date.now()
  for await (const event of instance.startTurn({ text: 'Use the saved context.' })) events.push(event)
  const result = events.at(-1)
  expect(result).toMatchObject({ type: 'turn-complete', contextUsage: { usedTokens: 160, maxTokens: 32000 } })
  const expiry = result?.type === 'turn-complete' ? result.contextUsage?.promptCacheExpiresAt : undefined
  if (!ttlMinutes) expect(expiry).toBeUndefined()
  else {
    expect(expiry).toBeGreaterThanOrEqual(before + ttlMinutes * 60_000)
    expect(expiry).toBeLessThanOrEqual(Date.now() + ttlMinutes * 60_000)
  }
})

it('passes the configured automatic compaction window to the Claude SDK and launch environment', async () => {
  const instance = new ClaudeInstance({ workspacePath: tmpdir(), claudeAutoCompactAfter: 300_000 }, ({ options }) => {
    expect(options?.settings).toEqual({ autoCompactWindow: 300_000, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000' } })
    expect(options?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('300000')
    expect(options?.resume).toBe('sess_abc')
    return {
      async *[Symbol.asyncIterator]() { yield successResult(0) },
      close() {},
    } as unknown as Query
  })
  const events = []
  for await (const event of instance.startTurn({ text: 'Continue the fixture conversation.', providerSessionId: 'sess_abc' })) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'turn-complete' })
})

it('hides the skills a thread turned off and reports the ones left', async () => {
  const instance = new ClaudeInstance({ workspacePath: tmpdir(), hiddenSkills: ['net-mend'], claudeAutoCompactAfter: 300_000 }, ({ options }) => {
    expect(options?.settings).toMatchObject({ autoCompactWindow: 300_000, skillOverrides: { 'net-mend': 'off' } })
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'system', subtype: 'init', session_id: 'sess_abc', skills: ['tide-check'], mcp_servers: [] }
        yield successResult(0)
      },
      close() {},
    } as unknown as Query
  })
  expect(instance.availableSkills()).toEqual([])
  for await (const _ of instance.startTurn({ text: 'Go' })) { /* until it ends */ }
  expect(instance.availableSkills()).toEqual(['tide-check'])
})

it('records the last root assistant message as the native boundary', async () => {
  const assistant = assistantWithToolUse('tool', 'Read', { path: 'note.txt' })
  const final = { ...assistant, uuid: crypto.randomUUID(), message: { content: [{ type: 'text', text: 'Finished.' }] } }
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, () => ({
    async *[Symbol.asyncIterator]() {
      yield assistant
      yield final
      yield { ...assistant, uuid: crypto.randomUUID(), parent_tool_use_id: 'tool' }
      yield successResult(0)
    },
    close() {},
  }) as unknown as Query)
  const events = []
  for await (const event of instance.startTurn({ text: 'Read the note.' })) events.push(event)
  expect(events.at(-1)).toMatchObject({ type: 'turn-complete', providerTurnId: final.uuid })
})

it('forks and remaps Claude history within the selected account without changing either source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-claude-fork-'))
  const providerSessionId = crypto.randomUUID()
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID())
  const plan = { providerSessionId, providerTurnId: ids[3], inheritedProviderTurnIds: [ids[1]!], prompt: '', response: '' }
  const originalHome = process.env.CLAUDE_CONFIG_DIR
  try {
    const accounts = await Promise.all(['work', 'personal'].map(async (name) => {
      const project = join(root, name, 'projects', 'fixture-project')
      await mkdir(project, { recursive: true })
      const source = ids.map((uuid, index) => {
        const type = index % 2 === 0 ? 'user' : 'assistant'
        return JSON.stringify({
          type, uuid, parentUuid: ids[index - 1] ?? null, sessionId: providerSessionId,
          isSidechain: false, cwd: root, timestamp: '2026-01-01T00:00:00.000Z', version: '2.1.191', userType: 'external',
          message: { role: type, content: [{ type: 'text', text: `${name} fixture ${index + 1}` }] },
        })
      }).join('\n') + '\n'
      await writeFile(join(project, `${providerSessionId}.jsonl`), source)
      return { name, project, source, instance: new ClaudeInstance({ workspacePath: root, home: name }) }
    }))
    const results = await Promise.all(accounts.map(({ instance }) => instance.fork(plan)))
    for (const [index, result] of results.entries()) {
      expect(result?.providerSessionId).not.toBe(providerSessionId)
      const { name, project, source, instance } = accounts[index]!
      const child = await readFile(join(project, `${result!.providerSessionId}.jsonl`), 'utf8')
      expect(child).toContain(`${name} fixture 4`)
      expect(child).not.toContain('fixture 5')
      const copied = result!.copiedProviderTurnIds!
      expect(copied[ids[1]!]).not.toBe(ids[1]!)
      expect(copied[ids[3]!]).not.toBe(ids[3]!)
      const grandchild = await instance.fork({ ...plan, providerSessionId: result!.providerSessionId, providerTurnId: copied[ids[1]!] })
      const nested = await readFile(join(project, `${grandchild!.providerSessionId}.jsonl`), 'utf8')
      expect(nested).toContain(`${name} fixture 2`)
      expect(nested).not.toContain('fixture 3')
      expect(await instance.fork({ ...plan, providerTurnId: crypto.randomUUID() })).toBeNull()
      expect(await readFile(join(project, `${providerSessionId}.jsonl`), 'utf8')).toBe(source)
    }
    expect(results[0]?.providerSessionId).not.toBe(results[1]?.providerSessionId)
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(originalHome)
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('reads the history of an account that has no folder of its own', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harness-claude-default-')))
  const providerSessionId = crypto.randomUUID()
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID())
  const project = join(root, '.claude/projects', root.replace(/[^a-z0-9-]/giu, '-'))
  try {
    await mkdir(project, { recursive: true })
    await writeFile(join(project, `${providerSessionId}.jsonl`), ids.map((uuid, index) => {
      const type = index % 2 === 0 ? 'user' : 'assistant'
      return JSON.stringify({ type, uuid, parentUuid: ids[index - 1] ?? null, sessionId: providerSessionId,
        isSidechain: false, cwd: root, timestamp: '2026-01-01T00:00:00.000Z', version: '2.1.191', userType: 'external',
        message: { role: type, content: [{ type: 'text', text: `Message ${index + 1}` }] },
      })
    }).join('\n') + '\n')
    // The home folder is settled when a process starts, so this needs one of its own.
    const { CLAUDE_CONFIG_DIR: _, ...host } = process.env
    const child = Bun.spawn([process.execPath, '-e', `
      import { ClaudeInstance } from ${JSON.stringify(join(import.meta.dir, '../src/claude.ts'))}
      const [root, providerSessionId, ...ids] = ${JSON.stringify([root, providerSessionId, ...ids])}
      const instance = new ClaudeInstance({ workspacePath: root })
      const { outcome } = await instance.rewind({ providerSessionId, beforeTurnId: ids[3], newestTurnId: ids[3], retainedTurnId: ids[1] })
      const fork = await instance.fork({ providerSessionId, providerTurnId: ids[1], inheritedProviderTurnIds: [], prompt: '', response: '' })
      console.log(outcome, typeof fork?.providerSessionId)
    `], { cwd: import.meta.dir, env: { ...host, HOME: root }, stdout: 'pipe', stderr: 'inherit' })
    expect(await new Response(child.stdout).text()).toBe('rewound string\n')
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('verifies Claude rewind and restart continuation in the selected account', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'harness-claude-rewind-')))
  const providerSessionId = crypto.randomUUID()
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID())
  const differentIds = Array.from({ length: 6 }, () => crypto.randomUUID())
  const point = { providerSessionId, beforeTurnId: ids[3]!, newestTurnId: ids[5]!, retainedTurnId: ids[1]! }
  const transcript = async (home: string, messages: string[]) => {
    const project = join(root, home, 'projects', root.replace(/[^a-z0-9-]/giu, '-'))
    await mkdir(project, { recursive: true })
    const content = messages.map((uuid, index) => {
      const type = index % 2 === 0 ? 'user' : 'assistant'
      return JSON.stringify({ type, uuid, parentUuid: messages[index - 1] ?? null, sessionId: providerSessionId,
        isSidechain: false, cwd: root, timestamp: '2026-01-01T00:00:00.000Z', version: '2.1.191', userType: 'external',
        message: { role: type, content: [{ type: 'text', text: `${home} messages ${index + 1}` }] },
      })
    }).join('\n') + '\n'
    const path = join(project, `${providerSessionId}.jsonl`)
    await writeFile(path, content)
    return { path, content }
  }
  try {
    const work = await transcript('work', ids)
    const personal = await transcript('personal', differentIds)
    let launches = 0
    const instance = new ClaudeInstance({ workspacePath: root, home: 'work' }, ({ prompt, options }) => {
      launches++
      expect(prompt).toBe('Send the edited prompt.')
      expect(options?.resume).toBe(providerSessionId)
      expect(options?.resumeSessionAt).toBe(ids[1]!)
      expect(options?.env?.CLAUDE_CONFIG_DIR).toBe(join(root, 'work'))
      return {
        async *[Symbol.asyncIterator]() { yield { ...successResult(0), session_id: providerSessionId } },
        close() {},
      } as unknown as Query
    })
    const other = new ClaudeInstance({ workspacePath: root, home: 'personal' })
    expect(await instance.rewind(point)).toEqual({ outcome: 'rewound' })
    expect(await other.rewind(point)).toMatchObject({ outcome: 'unchanged' })
    expect(await instance.rewind({ ...point, newestTurnId: ids[3]! })).toMatchObject({ outcome: 'unchanged' })
    expect(await instance.rewind({ ...point, newestTurnId: ids[3]!, activeResumeSessionAt: ids[3]! })).toEqual({ outcome: 'rewound' })
    expect(await instance.rewind({ ...point, retainedTurnId: ids[5]! })).toMatchObject({ outcome: 'unchanged' })
    expect(await instance.rewind({ ...point, retainedTurnId: undefined, beforeTurnId: ids[1]!, verifyOnly: true })).toEqual({ outcome: 'rewound' })
    const events = []
    for await (const event of instance.startTurn({ text: 'Send the edited prompt.', providerSessionId, resumeSessionAt: ids[1] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn-complete' })
    for await (const event of instance.startTurn({ text: 'Do not launch.', providerSessionId, resumeSessionAt: differentIds[1] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('saved rewind point') })
    expect(launches).toBe(1)
    const resume = { text: 'Continue the same conversation.', providerSessionId, requireResume: true, restartContinuation: true } as const
    const account = (home: string) => new ClaudeInstance({ workspacePath: root, home }, ({ prompt, options }) => {
      launches++
      expect(prompt).toBe(resume.text)
      expect(options?.resume).toBe(providerSessionId)
      expect(options?.env?.CLAUDE_CONFIG_DIR).toBe(join(root, 'work'))
      return {
        async *[Symbol.asyncIterator]() { yield { ...successResult(0), session_id: providerSessionId } },
        close() {},
      } as unknown as Query
    })
    for await (const event of account('work').startTurn(resume)) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn-complete' })
    for await (const event of account('unconfigured').startTurn(resume)) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'resume-unavailable' })
    expect(launches).toBe(2)
    expect(await readFile(work.path, 'utf8')).toBe(work.content)
    expect(await readFile(personal.path, 'utf8')).toBe(personal.content)
  }
  finally { await rm(root, { recursive: true, force: true }) }
}, 60_000)

it('ends the foreground turn while Claude continues to report a tracked child', async () => {
  const release = Promise.withResolvers<void>()
  const childClosed = Promise.withResolvers<void>()
  const stopCalls: string[] = []
  const stopReady = Promise.withResolvers<void>()
  const task = { type: 'system', task_id: 'task-1', session_id: 'sess_abc', tool_use_id: 'launch-worker' }
  const sibling = { ...task, task_id: 'task-2', tool_use_id: 'launch-sibling' }
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, ({ prompt }) => {
    expect(typeof prompt).not.toBe('string')
    return {
      async *[Symbol.asyncIterator]() {
        const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]()
        expect(await input.next()).toMatchObject({ value: { message: { content: 'Start a worker' } } })
        const inputClosed = input.next()
        yield { ...task, subtype: 'task_started', task_type: 'local_agent', description: 'Check notes' }
        yield { ...sibling, subtype: 'task_started', task_type: 'local_agent', description: 'Check sibling' }
        yield streamDelta('Root finished')
        yield successResult(0)
        await stopReady.promise
        yield { ...sibling, subtype: 'task_notification', status: 'stopped', summary: 'Sibling stopped' }
        await release.promise
        yield { ...assistantWithToolUse('read-notes', 'Read', {}), parent_tool_use_id: 'launch-worker' }
        yield { ...toolResult('read-notes', false), parent_tool_use_id: 'launch-worker' }
        yield {
          type: 'assistant', session_id: 'sess_abc', parent_tool_use_id: 'launch-worker',
          message: { content: [{ type: 'text', text: 'Worker finished after the root' }] },
        }
        yield { ...task, subtype: 'task_notification', status: 'completed', summary: 'Notes checked' }
        void inputClosed
      },
      async stopTask(taskId: string) {
        stopCalls.push(taskId)
        if (stopCalls.length === 1) throw new Error('Claude could not stop the task')
        await stopReady.promise
      },
      close() { childClosed.resolve() },
    } as unknown as Query
  })
  const late: Array<{ nativeId: string, event: unknown }> = []
  let settled = 0
  try {
    const foreground = []
    for await (const event of instance.startTurn({
      text: 'Start a worker',
      onBackgroundSubagentsSettled() { settled++ },
      async onBackgroundSubagent(nativeId, event) {
        late.push({ nativeId, event })
        return true
      },
    })) foreground.push(event)
    expect(foreground.map(event => event.type)).toEqual(['session-bound', 'subagent-update', 'subagent-update', 'assistant-delta', 'turn-complete'])
    expect(late).toEqual([])
    expect(instance.hasBackgroundSubagents()).toBe(true)
    expect(settled).toBe(0)
    const launch = { taskId: 'task-2', parentCallId: 'launch-sibling', providerSessionId: 'sess_abc' }
    expect(await instance.stopSubagent({ ...launch, providerSessionId: 'another-conversation' })).toBe(false)
    expect(await instance.stopSubagent({ ...launch, parentCallId: 'old-launch' })).toBe(false)
    expect(instance.subagentStopState(launch)).toBe('available')
    expect(await instance.stopSubagent(launch)).toBe(false)
    expect(instance.subagentStopState(launch)).toBe('available')
    const one = instance.stopSubagent(launch)
    const two = instance.stopSubagent(launch)
    expect(instance.subagentStopState(launch)).toBe('requested')
    stopReady.resolve()
    expect(await Promise.all([one, two])).toEqual([true, true])
    expect(stopCalls).toEqual(['task-2', 'task-2'])
    expect(instance.hasBackgroundSubagents()).toBe(true)
    release.resolve()
    await childClosed.promise
    expect(instance.hasBackgroundSubagents()).toBe(false)
    expect(settled).toBe(1)
    expect(instance.subagentStopState(launch)).toBeUndefined()
    expect(late).toMatchObject([
      { nativeId: 'sess_abc', event: { type: 'subagent-update', update: { taskId: 'task-2', status: 'stopped' } } },
      { nativeId: 'sess_abc', event: { type: 'tool-call-begin', callId: 'read-notes', parentCallId: 'launch-worker' } },
      { nativeId: 'sess_abc', event: { type: 'tool-call-end', callId: 'read-notes', ok: true } },
      { nativeId: 'sess_abc', event: { type: 'subagent-delta', text: 'Worker finished after the root\n\n' } },
      { nativeId: 'sess_abc', event: { type: 'subagent-update', update: { status: 'completed' } } },
    ])
  }
  finally {
    stopReady.resolve()
    release.resolve()
    await instance.stop()
  }
}, 30_000)

it('adopts a top-level task notification continuation from the same Claude query', async () => {
  const release = Promise.withResolvers<void>()
  const adoption = Promise.withResolvers<AsyncIterable<ProviderEvent>>()
  const task = { type: 'system', task_id: 'wake-task', session_id: 'sess_abc', tool_use_id: 'launch-worker' }
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, () => ({
    async *[Symbol.asyncIterator]() {
      yield { ...task, subtype: 'task_started', task_type: 'local_agent', spawn_depth: 1, description: 'Check notes' }
      yield streamDelta('Root finished')
      yield successResult(0.05)
      await release.promise
      yield { ...task, subtype: 'task_notification', status: 'completed', summary: 'Child report' }
      yield { type: 'system', subtype: 'init', session_id: 'sess_abc' }
      yield { type: 'stream_event', session_id: 'sess_abc', parent_tool_use_id: null, event: { type: 'message_start' } }
      yield streamDelta('Parent woke')
      yield successResult(0.07)
    },
    close() {},
  }) as unknown as Query)
  const background: string[] = []
  try {
    const first = []
    for await (const event of instance.startTurn({
      text: 'Start a worker',
      async onBackgroundSubagent(nativeId, event) {
        expect(nativeId).toBe('sess_abc')
        background.push(event.type)
        return true
      },
      async onNativeSubagentContinuation(nativeId, taskId, events) {
        expect(nativeId).toBe('sess_abc')
        expect(taskId).toBe('wake-task')
        expect(background).toEqual(['subagent-update'])
        adoption.resolve(events)
        return true
      },
    })) first.push(event)
    expect(first.at(-1)).toMatchObject({ type: 'turn-complete', costMicros: 50_000 })
    release.resolve()
    const second = []
    for await (const event of await adoption.promise) second.push(event)
    expect(second).toMatchObject([
      { type: 'assistant-delta', text: 'Parent woke' },
      { type: 'turn-complete', costMicros: 20_000 },
    ])
  }
  finally {
    release.resolve()
    await instance.stop()
  }
}, 15_000)

it('keeps existing child and tool updates attached to their launch while receiving a new prompt', async () => {
  let queries = 0
  const task = { type: 'system', task_id: 'worker', session_id: 'sess_abc', tool_use_id: 'launch-worker' }
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, ({ prompt }) => {
    queries++
    return {
      async *[Symbol.asyncIterator]() {
        const prompts = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]()
        expect(await prompts.next()).toMatchObject({ value: { message: { content: 'Start a worker' } } })
        yield { ...task, subtype: 'task_started', task_type: 'local_agent', description: 'Check notes' }
        yield streamDelta('Started')
        yield successResult(0.10)
        expect(await prompts.next()).toMatchObject({ value: { message: { content: 'Ask a follow-up' } } })
        yield streamDelta('Second reply')
        yield { ...assistantWithToolUse('notes', 'Read', {}), parent_tool_use_id: 'launch-worker' }
        yield { ...toolResult('notes', false), parent_tool_use_id: 'launch-worker' }
        yield { type: 'assistant', session_id: 'sess_abc', parent_tool_use_id: 'launch-worker',
          message: { content: [{ type: 'text', text: 'Worker report' }] } }
        yield { ...task, subtype: 'task_notification', status: 'completed', summary: 'Notes checked' }
        yield successResult(0.15)
      },
      close() {},
    } as unknown as Query
  })
  const oldEvents: ProviderEvent[] = []
  const oldReply = []
  for await (const event of instance.startTurn({
    text: 'Start a worker',
    async onBackgroundSubagent(id, event, retainedQuery) {
      expect(id).toBe(task.session_id)
      expect(retainedQuery).toBe(true)
      oldEvents.push(event)
      return true
    },
  })) oldReply.push(event)
  expect(instance.canReuseBackgroundQuery()).toBe(true)
  const newReply = []
  for await (const event of instance.startTurn({
    text: 'Ask a follow-up', providerSessionId: task.session_id,
    async onBackgroundSubagent() { throw new Error('The follow-up does not own the worker.') },
  })) newReply.push(event)
  expect(queries).toBe(1)
  expect(oldReply.at(-1)).toMatchObject({ type: 'turn-complete', costMicros: 100_000 })
  expect(newReply).toMatchObject([
    { type: 'session-bound', providerSessionId: task.session_id },
    { type: 'assistant-delta', text: 'Second reply' },
    { type: 'turn-complete', costMicros: 50_000 },
  ])
  expect(oldEvents).toMatchObject([
    { type: 'tool-call-begin', callId: 'notes' },
    { type: 'tool-call-end', callId: 'notes' },
    { type: 'subagent-delta', text: 'Worker report\n\n' },
    { type: 'subagent-update', update: { status: 'completed' } },
  ])
}, 15_000)

it('separates a native wake that reaches the retained query ahead of the next user reply', async () => {
  const adopted = Promise.withResolvers<ProviderEvent[]>()
  const task = { type: 'system', task_id: 'late-worker', session_id: 'sess_abc', tool_use_id: 'launch-late' }
  const instance = new ClaudeInstance({ workspacePath: tmpdir() }, ({ prompt }) => ({
    async *[Symbol.asyncIterator]() {
      const prompts = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      await prompts.next()
      yield { ...task, subtype: 'task_started', task_type: 'local_agent', spawn_depth: 1, description: 'Check notes' }
      yield successResult(0.1)
      expect(await prompts.next()).toMatchObject({ value: { message: { content: 'Next request' } } })
      yield { ...task, subtype: 'task_notification', status: 'completed', summary: 'Checked' }
      yield { type: 'system', subtype: 'init', session_id: task.session_id }
      yield streamDelta('Native wake')
      yield { ...successResult(0.12), origin: { kind: 'task-notification' }, result: 'Native wake' }
      yield { type: 'system', subtype: 'init', session_id: task.session_id }
      yield streamDelta('User reply')
      yield successResult(0.16)
    },
    close() {},
  }) as unknown as Query)
  try {
    for await (const _event of instance.startTurn({
      text: 'Launch child',
      async onBackgroundSubagent() { return true },
      async onNativeSubagentContinuation(id, taskId, events, retainedQuery) {
        expect([id, taskId, retainedQuery]).toEqual([task.session_id, task.task_id, true])
        const output = []
        for await (const event of events) output.push(event)
        adopted.resolve(output)
        return true
      },
    })) { /* Drain the launch turn. */ }
    const output = []
    for await (const event of instance.startTurn({
      text: 'Next request', providerSessionId: task.session_id,
      async onBackgroundSubagent() { return true },
    })) output.push(event)
    expect(output.slice(1)).toMatchObject([
      { type: 'assistant-delta', text: 'User reply' },
      { type: 'turn-complete', costMicros: 40_000 },
    ])
    expect(await adopted.promise).toMatchObject([
      { type: 'assistant-delta', text: 'Native wake' },
      { type: 'turn-complete', costMicros: 20_000 },
    ])
  }
  finally { await instance.stop() }
}, 15_000)

describe('Claude driver — translating the SDK stream', () => {
  it('turns a text delta into an assistant delta', () => {
    expect(translate(streamDelta('Hello'))).toEqual([{ type: 'assistant-delta', text: 'Hello' }])
  })

  it('keeps child text and tool ancestry separate from the parent transcript', () => {
    expect(translate({ ...streamDelta('Child reply'), parent_tool_use_id: 'toolu_agent' } as SDKMessage)).toEqual([])
    expect(translate({
      type: 'assistant', parent_tool_use_id: 'toolu_agent',
      message: { content: [{ type: 'text', text: 'Child reply' }] },
    } as SDKMessage)).toEqual([{ type: 'subagent-delta', parentCallId: 'toolu_agent', text: 'Child reply\n\n' }])
    expect(translate({ ...assistantWithToolUse('child_read', 'Read', {}), parent_tool_use_id: 'toolu_agent' } as SDKMessage))
      .toEqual([{ type: 'tool-call-begin', callId: 'child_read', toolName: 'Read', args: {}, parentCallId: 'toolu_agent' }])
  })

  it('translates native subagent updates without exposing task output paths', () => {
    const task = { type: 'system', task_id: 'task-1', session_id: 'sess_abc' }
    const started = { ...task, subtype: 'task_started', task_type: 'local_agent', tool_use_id: 'launch', description: 'Review notes' }
    expect(translate(started as SDKMessage)).toEqual([{ type: 'subagent-update', update: {
      kind: 'started', taskId: 'task-1', providerSessionId: 'sess_abc', parentCallId: 'launch', title: 'Review notes',
    } }])
    expect(translate({ ...started, skip_transcript: true } as SDKMessage)).toEqual([])
    expect(translate({ ...started, task_type: 'local_bash' } as SDKMessage)).toEqual([])
    expect(translate({ ...task, subtype: 'task_updated', patch: { status: 'killed' } } as SDKMessage))
      .toMatchObject([{ type: 'subagent-update', update: { kind: 'changed', status: 'stopped' } }])
    const finish = translate({ ...task, subtype: 'task_notification', status: 'completed', summary: 'Done', output_file: '/tmp/private.log' } as SDKMessage)
    expect(finish).toMatchObject([{ type: 'subagent-update', update: { kind: 'changed', status: 'completed', summary: 'Done' } }])
    expect(JSON.stringify(finish)).not.toContain('/tmp/private.log')
  })

  it('ignores non-text deltas', () => {
    const thinking = {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '...' } },
      parent_tool_use_id: null,
      uuid: '00000000-0000-0000-0000-000000000005',
      session_id: 'sess_abc',
    } as unknown as SDKMessage
    expect(translate(thinking)).toEqual([])
  })

  it('does not emit assistant text twice', () => {
    // With `includePartialMessages` the same text arrives as deltas *and* in
    // the complete assistant message. Emitting both would duplicate every
    // sentence in the transcript, so the complete message contributes nothing.
    const complete = {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Hello there' }] },
      parent_tool_use_id: null,
      uuid: '00000000-0000-0000-0000-000000000006',
      session_id: 'sess_abc',
    } as unknown as SDKMessage
    expect(translate(complete)).toEqual([])
  })

  it('emits a tool call from an assistant message', () => {
    expect(translate(assistantWithToolUse('toolu_1', 'Bash', { command: 'ls' })))
      .toEqual([{ type: 'tool-call-begin', callId: 'toolu_1', toolName: 'Bash', args: { command: 'ls' } }])
  })

  it('emits every tool call in a parallel batch', () => {
    const parallel = {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'a', name: 'Read', input: {} },
          { type: 'tool_use', id: 'b', name: 'Grep', input: {} },
        ],
      },
      parent_tool_use_id: null,
      uuid: '00000000-0000-0000-0000-000000000007',
      session_id: 'sess_abc',
    } as unknown as SDKMessage
    expect(translate(parallel).map(e => (e as { callId: string }).callId)).toEqual(['a', 'b'])
  })

  it('pairs a tool result back to its call', () => {
    expect(translate(toolResult('toolu_1', false)))
      .toEqual([{ type: 'tool-call-end', callId: 'toolu_1', ok: true }])
  })

  it('marks a failed tool result as not ok', () => {
    expect(translate(toolResult('toolu_1', true)))
      .toEqual([{ type: 'tool-call-end', callId: 'toolu_1', ok: false }])
  })

  it('treats an absent is_error as success', () => {
    const noFlag = {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2' }] },
      parent_tool_use_id: null,
      uuid: '00000000-0000-0000-0000-000000000008',
      session_id: 'sess_abc',
    } as unknown as SDKMessage
    expect(translate(noFlag)).toEqual([{ type: 'tool-call-end', callId: 'toolu_2', ok: true }])
  })

  it('ignores an ordinary user message with no tool results', () => {
    const plain = {
      type: 'user',
      message: { content: 'just text' },
      parent_tool_use_id: null,
      uuid: '00000000-0000-0000-0000-000000000009',
      session_id: 'sess_abc',
    } as unknown as SDKMessage
    expect(translate(plain)).toEqual([])
  })
})

describe('Claude driver — turn completion', () => {
  it('reports usage and cost in integer micro-USD', () => {
    // Integer micros, because summing a thousand float costs drifts.
    expect(translate(successResult(0.0123, 100, 250))).toEqual([
      { type: 'turn-complete', tokensIn: 100, tokensOut: 250, costMicros: 12300 },
    ])
  })

  it('counts cached input, which Claude reports beside the rest', () => {
    const message = successResult(0, 100, 250) as unknown as { usage: Record<string, number> }
    message.usage.cache_read_input_tokens = 4000
    message.usage.cache_creation_input_tokens = 900
    expect(translate(message as unknown as SDKMessage)).toEqual([
      { type: 'turn-complete', tokensIn: 5000, tokensOut: 250, cacheRead: 4000, cacheWrite: 900, costMicros: 0 },
    ])
  })

  it('carries the successful result as the final answer without emitting it again as a delta', () => {
    const message = { ...successResult(0, 100, 200), result: 'The final answer from Claude.' }
    expect(translate(message)).toEqual([{
      type: 'turn-complete', tokensIn: 100, tokensOut: 200, costMicros: 0, finalResponse: 'The final answer from Claude.',
    }])
  })

  it('rounds sub-micro costs rather than truncating to zero', () => {
    expect((translate(successResult(0.0000004))[0] as { costMicros: number }).costMicros).toBe(0)
    expect((translate(successResult(0.0000006))[0] as { costMicros: number }).costMicros).toBe(1)
  })

  it('reports a failed turn as an error', () => {
    const failure = {
      type: 'result',
      subtype: 'error_during_execution',
      uuid: '00000000-0000-0000-0000-00000000000a',
      session_id: 'sess_abc',
    } as unknown as SDKMessage
    expect(translate(failure)).toEqual([{ type: 'error', message: 'turn failed: error_during_execution' }])
  })
})

describe('Claude driver — the unmodelled remainder', () => {
  it('drops message types the engine has no event for', () => {
    // The SDK union is wide and grows with each release. A message we do not
    // model is not an error — the driver is where that decision belongs, so a
    // new SDK message type never reaches the engine as garbage.
    for (const type of ['system', 'hook_started', 'plugin_install', 'task_started', 'auth_status']) {
      const message = { type, uuid: 'u', session_id: 's' } as unknown as SDKMessage
      expect(translate(message)).toEqual([])
    }
  })
})

describe('Driver registry', () => {
  it('resolves the claude driver', () => {
    expect(resolveDriver('claude')?.kind).toBe('claude')
  })

  it('resolves every kind the contract declares', () => {
    // A registered driver can say "codex is not installed". An unregistered one
    // produces "no driver for codex", which the user cannot act on.
    for (const kind of driverKinds())
      expect(resolveDriver(kind)?.kind).toBe(kind)
    expect(driverKinds().sort()).toEqual(['acp', 'antigravity', 'claude', 'codex', 'copilot', 'cursor', 'fx', 'grok', 'kiro', 'muse', 'opencode', 'pi'])
  })

  it('returns null for a kind this build does not ship', () => {
    // Null rather than throwing: a session recorded against a driver we do not
    // have must surface as unavailable, not crash the server at hydrate.
    expect(resolveDriver('nonesuch' as DriverKind)).toBeNull()
  })
})

describe('a turn refused by a usage limit', () => {
  const failure = (status: number) => ({
    type: 'result', subtype: 'success', is_error: true, api_error_status: status, result: 'You have hit your limit.', session_id: 'sess_abc',
    total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {},
  })
  const report = (info: object) => ({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 'sess_abc' })
  const last = async (...messages: object[]) => {
    const instance = new ClaudeInstance({ workspacePath: tmpdir() }, () => ({
      async *[Symbol.asyncIterator]() { yield* messages },
      close() {},
    }) as unknown as Query)
    const events = []
    for await (const event of instance.startTurn({ text: 'Go on.' })) events.push(event)
    return events.at(-1)
  }

  it('carries the reset Claude reported', async () => {
    const resetsAt = 1_800_000_000
    expect(await last(report({ status: 'rejected', resetsAt, rateLimitType: 'five_hour' }), failure(429))).toMatchObject({ type: 'error', usageLimit: { resetsAt: resetsAt * 1000 } })
    // Claude stops repeating an unchanged report, but each refused reply still names the limit.
    const refused = { type: 'assistant', session_id: 'sess_abc', parent_tool_use_id: null, error: 'rate_limit', message: { content: [] }, api_error_params: { rate_limit_info: { status: 'rejected', resetsAt } } }
    expect(await last(refused, failure(429))).toMatchObject({ usageLimit: { resetsAt: resetsAt * 1000 } })
    expect(await last(failure(429))).toMatchObject({ usageLimit: {} })
  })

  it('does not blame a limit the account is not held by', async () => {
    for (const info of [{ status: 'allowed_warning', resetsAt: 1_800_000_000 }, { status: 'rejected', isUsingOverage: true }])
      expect(await last(report(info), failure(500))).toEqual({ type: 'error', message: 'You have hit your limit.' })
  })
})

describe('a failed result is not a completion', () => {
  /** The result message Claude Code actually returns for a model that does not exist. */
  function errorResult(): SDKMessage {
    return {
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 404,
      duration_ms: 1020,
      duration_api_ms: 0,
      num_turns: 1,
      result: "There's an issue with the selected model (not-a-real-model). It may not exist or you may not have access to it.",
      session_id: 's',
      total_cost_usd: 0,
      usage: { input_tokens: 0, output_tokens: 0 },
      modelUsage: {},
      permission_denials: [],
      uuid: 'u',
    } as unknown as SDKMessage
  }

  it('treats is_error as the verdict, not the subtype', () => {
    // Verbatim from a live run: subtype is `success` and is_error is true.
    // Reading only the subtype recorded a 404 as a finished turn with zero
    // tokens — a transcript entry that completed and said nothing.
    expect(translate(errorResult())).toEqual([{
      type: 'error',
      message: "There's an issue with the selected model (not-a-real-model). It may not exist or you may not have access to it.",
    }])
  })

  it('carries the sentence the user can act on', () => {
    const [event] = translate(errorResult())
    expect(event.type).toBe('error')
    // `turn failed: success` is what the subtype alone would have produced.
    expect(event.type === 'error' && event.message).not.toContain('turn failed')
  })

  it('still completes a genuinely successful turn', () => {
    const ok = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 's',
      total_cost_usd: 0.0153,
      usage: { input_tokens: 10, output_tokens: 45 },
      uuid: 'u',
    } as unknown as SDKMessage
    expect(translate(ok)).toEqual([{
      type: 'turn-complete',
      tokensIn: 10,
      tokensOut: 45,
      costMicros: 15300,
    }])
  })

  it('falls back to the subtype when there is no message', () => {
    const aborted = {
      type: 'result',
      subtype: 'error_during_execution',
      session_id: 's',
      usage: { input_tokens: 0, output_tokens: 0 },
      uuid: 'u',
    } as unknown as SDKMessage
    expect(translate(aborted)).toEqual([{ type: 'error', message: 'turn failed: error_during_execution' }])
  })
})
