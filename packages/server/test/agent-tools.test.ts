import type { ClientCommand, PermissionMode } from '@harness/contract'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '@harness/engine'
import { agentToolsCommand } from '../src/browser-mcp-servers'
import { serve } from '../src/server'
import { prepareDatabase, TestClient } from './fixtures/host'

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-agent-tools-')))
type Server = { url: string, headers: Record<string, string> }
type Turn = { text: string, folder: string, resumed?: string, server: Server, finish: (reply?: string) => void }
const turns: Turn[] = []
let host: Awaited<ReturnType<typeof serve>>
let next = 0
const clients: Client[] = []

async function send(command: ClientCommand) {
  const id = `agent-tools-${++next}`
  await host.engine.dispatch({ id, at: Date.now(), command })
  return derivedId(id)
}
const session = (id: number) => host.engine.current.sessions.get(id)!
async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = read()
    if (value) return value
    await Bun.sleep(10)
  }
  throw new Error('nothing happened in time')
}
/** Turns begin in their own time, so each is found by its message. */
const started = (ending: string) => until(() => turns.find(turn => turn.text.endsWith(ending)))
async function open(workspaceId: number, permissionMode?: PermissionMode) {
  return send({ type: 'session.create', workspaceId, driverKind: 'claude', ...(permissionMode && { permissionMode }) })
}
/** Starts a turn and returns the tools its agent was given. */
async function agent(sessionId: number, text = `Look into #${sessionId}`) {
  await send({ type: 'session.turn.start', sessionId, text })
  void host.runtime.runTurn(sessionId, session(sessionId).turns.at(-1)!.id, text)
  const turn = await started(text)
  const { server } = turn
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }))
  clients.push(client)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean, content: { text: string }[] }
    return result.isError ? result.content[0]!.text : JSON.parse(result.content[0]!.text)
  }
  return { turn, server, client, call }
}

let project: number
let elsewhere: number
let profile: number
beforeAll(async () => {
  const databasePath = join(folder, 'test.sqlite')
  prepareDatabase(databasePath)
  host = await serve({ port: 0, databasePath, resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create(config) {
      return {
        async *startTurn(input) {
          const done = Promise.withResolvers<string>()
          turns.push({ text: input.text, folder: config.workspacePath, resumed: input.providerSessionId, server: config.mcpServers![0] as unknown as Server, finish: (reply = 'Done.') => done.resolve(reply) })
          yield { type: 'session-bound', providerSessionId: input.providerSessionId ?? crypto.randomUUID() }
          const reply = await done.promise
          yield { type: 'assistant-delta', text: reply }
          yield { type: 'turn-complete', finalResponse: reply, tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }) })
  for (const name of ['app', 'other']) mkdirSync(join(folder, name))
  await send({ type: 'workspace.register', path: join(folder, 'app'), trusted: true })
  project = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('/app'))!.id
  profile = host.engine.current.workspaces.get(project)!.profileId
  const second = await send({ type: 'profile.create', name: 'Personal' })
  await send({ type: 'workspace.register', profileId: second, path: join(folder, 'other'), trusted: true })
  elsewhere = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('/other'))!.id
  await send(agentToolsCommand(profile))
})
afterAll(async () => {
  for (const turn of turns) turn.finish()
  await Promise.all(clients.map(client => client.close()))
  await host.stop()
  rmSync(folder, { recursive: true, force: true })
})

it('offers tools to a standard client, and lists only this profile', async () => {
  const [here, there] = [await open(project), await open(elsewhere)]
  const { client, call, turn } = await agent(here, 'Fix the login page')
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['thread_list', 'thread_read', 'thread_wait', 'thread_rename', 'thread_send', 'thread_create', 'worktree_move', 'secret_request'])
  const listed = await call('thread_list')
  expect(listed).toMatchObject({ this_thread: here, threads: [{ thread_id: here, title: 'Fix the login page', project: 'app', state: 'running' }] })
  for (const [name, args] of [['thread_read', {}], ['thread_wait', {}], ['thread_send', { message: 'hi' }], ['thread_rename', { title: 'Mine' }]] as const)
    expect(await call(name, { thread_id: there, ...args })).toBe(`This profile has no thread #${there}.`)
  expect(session(there).navigation?.title).toBeUndefined()
  expect(await call('thread_rename', { title: 'Login\n page ' })).toMatchObject({ title: 'Login page' })
  expect(await call('thread_read', { thread_id: here, extra: 1 })).toBe('extra is not an argument of thread_read.')
  expect(await call('thread_list', { limit: 500 })).toBe('limit is not valid.')
  turn.finish()
})

it('starts an idle thread, queues for a busy one, and returns the reply', async () => {
  const [from, to] = [await open(project), await open(project)]
  const { call, turn } = await agent(from, 'Plan it')
  expect(await call('thread_send', { thread_id: to, message: 'Check the tests' })).toMatchObject({ delivered: 'started' })
  const first = await started('Check the tests')
  expect(first.text).toBe(`From thread #${from} (relay 1 of 4): Plan it\n\nCheck the tests`)
  expect(await call('thread_send', { thread_id: to, message: 'Then the docs' })).toMatchObject({ delivered: 'queued' })
  expect(await call('thread_wait', { thread_id: to, seconds: 1 })).toMatchObject({ finished: false })
  first.finish('All green. ' + 'x'.repeat(7000))
  const second = await started('Then the docs')
  second.finish('Docs checked.')
  expect(await call('thread_wait', { thread_id: to })).toMatchObject({ finished: true, reply: 'Docs checked.' })
  const read = await call('thread_read', { thread_id: to })
  expect(read.turns.map((item: { next_offset?: number }) => item.next_offset)).toEqual([undefined, 6000])
  expect((await call('thread_read', { thread_id: to, turn_id: read.turns[1].turn_id, offset: 6000 })).turns[0].reply).toBe('x'.repeat(1011))
  expect(await call('thread_send', { thread_id: from, message: 'me' })).toContain('Choose another thread.')
  turn.finish()
})

it('never reaches a thread with more access', async () => {
  const [asks, trusted] = [await open(project, 'approval-required'), await open(project, 'full-access')]
  const limited = await agent(asks)
  expect(await limited.call('thread_send', { thread_id: trusted, message: 'rm everything' })).toContain('can do more without asking')
  expect(session(trusted).turns).toHaveLength(0)
  limited.turn.finish()
  const free = await agent(trusted)
  await until(() => session(asks).state === 'idle')
  expect(await free.call('thread_send', { thread_id: asks, message: 'Carry on' })).toMatchObject({ delivered: 'started' })
  free.turn.finish()
})

it('starts threads like its own, a few at a time, and only for the user', async () => {
  const from = await open(project, 'approval-required')
  const { call, turn } = await agent(from, 'Split this up')
  const created = await call('thread_create', { message: 'Write the parser', title: 'Parser' })
  expect(created).toMatchObject({ title: 'Parser', project: 'app' })
  expect(session(created.thread_id)).toMatchObject({ workspaceId: project, permissionMode: 'approval-required', driverKind: 'claude' })
  const { server } = await started('Write the parser')
  const nested = await fetch(server.url, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'thread_create', arguments: { message: 'More' } } }) }).then(reply => reply.json())
  expect(nested.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('only the user can start more threads') }] })
  for (let index = 0; index < 4; index++) expect(await call('thread_create', { message: 'Part ' + index })).toHaveProperty('thread_id')
  expect(await call('thread_create', { message: 'One more' })).toBe('One turn can start 5 threads. Ask the user before doing more.')
  turn.finish()
})

it('stops messages from circling between threads', async () => {
  const [left, right] = [await open(project), await open(project)]
  const { turn, call } = await agent(left, 'From thread #1 (relay 4 of 4): Loop\n\nAgain')
  expect(await call('thread_send', { thread_id: right, message: 'Again' })).toContain('too many times')
  turn.finish()
})

it('refuses other callers, pages, stopped agents, and threads that turned it off', async () => {
  const id = await open(project)
  const { server, turn } = await agent(id)
  const ask = (headers: Record<string, string>) => fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' }).then(reply => reply.status)
  expect(await ask(server.headers)).toBe(200)
  expect(await ask({})).toBe(401)
  expect(await ask({ Authorization: 'Bearer ' + 'a'.repeat(43) })).toBe(401)
  expect(await ask({ ...server.headers, origin: new URL(server.url).origin })).toBe(401)
  await send({ type: 'session.mcp.set', sessionId: id, name: 'harness', enabled: false })
  expect(await ask(server.headers)).toBe(401)
  await send({ type: 'session.mcp.set', sessionId: id, name: 'harness', enabled: null })
  expect(await ask(server.headers)).toBe(200)
  turn.finish()
  await host.runtime.stopSession(id)
  expect(await ask(server.headers)).toBe(401)
  const log = JSON.stringify([...host.engine.current.profiles.values()].map(row => row.mcpServers))
  expect(log).toContain('harness:threads')
  expect(log).not.toContain('Bearer')
})

/** Sends a command the way a page does, because only that runs an agent or answers one. */
async function fromPage(command: ClientCommand, done: () => unknown) {
  const page = await TestClient.connect(`ws://127.0.0.1:${host.server.port}/ws`)
  page.send({ t: 'dispatch', envelope: { id: `agent-tools-${++next}`, at: Date.now(), command } })
  await until(() => Boolean(done()))
  page.close()
}
async function answer(sessionId: number, response: { value: string } | { answers: null }) {
  const pending = await until(() => session(sessionId).pendingInputs[0])
  await fromPage({ type: 'session.input.respond', sessionId, requestId: pending.requestId, ...response } as ClientCommand, () => !session(sessionId).pendingInputs.length)
  return pending
}

it('gives an agent a secret as a private file, and never records it', async () => {
  const id = await open(project)
  const { call, turn } = await agent(id, 'Set up payments')
  expect(await call('secret_request', { name: 'not a name', reason: 'x' })).toContain('like an environment variable')
  const waiting = call('secret_request', { name: 'STRIPE_API_KEY', reason: 'To list\n your products' })
  const asked = await answer(id, { value: '  sk-very-private-value ' })
  expect(asked.questions[0]).toMatchObject({ sensitive: true, question: 'Enter STRIPE_API_KEY for the agent', header: expect.stringContaining('"To list your products"') })
  const saved = await waiting
  expect(saved).toMatchObject({ name: 'STRIPE_API_KEY', status: 'saved' })
  expect(readFileSync(saved.file, 'utf8')).toBe('sk-very-private-value')
  expect(statSync(saved.file).mode & 0o777).toBe(0o600)
  turn.finish()
  await until(() => session(id).state === 'idle')
  for (const name of readdirSync(folder).filter(name => name.startsWith('test.sqlite') && statSync(join(folder, name)).isFile()))
    expect(readFileSync(join(folder, name)).includes('sk-very-private-value')).toBe(false)
})

it('takes no for an answer, and closes a request with its turn', async () => {
  const id = await open(project)
  const { call, turn } = await agent(id, 'Read the mail')
  const waiting = call('secret_request', { name: 'MAIL_PASSWORD', reason: 'To sign in' })
  await until(() => session(id).pendingInputs[0])
  expect(await call('secret_request', { name: 'OTHER', reason: 'Too' })).toContain('not answered your request for MAIL_PASSWORD')
  await answer(id, { answers: null })
  expect(await waiting).toContain('The user declined')
  // Asking again in the same turn does not reach the user.
  expect(await call('secret_request', { name: 'MAIL_PASSWORD', reason: 'Please' })).toContain('The user declined')
  expect(session(id).pendingInputs).toHaveLength(0)
  const unanswered = call('secret_request', { name: 'OTHER', reason: 'Too' })
  await until(() => session(id).pendingInputs[0])
  turn.finish()
  expect(await unanswered).toMatch(/closed when the turn stopped|turn has ended/u)
})

it('moves a thread to its own worktree when the turn ends', async () => {
  const path = join(folder, 'repository')
  mkdirSync(path)
  const git = (cwd: string, ...args: string[]) => {
    const run = Bun.spawnSync(['git', '-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', ...args])
    if (!run.success) throw new Error(run.stderr.toString())
    return run.stdout.toString().trim()
  }
  git(path, 'init', '-q', '-b', 'main')
  writeFileSync(join(path, 'app.ts'), 'one\n')
  git(path, 'add', '.')
  git(path, 'commit', '-qm', 'Start')
  await send({ type: 'workspace.register', path, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path === path)!.id
  const id = await open(workspace)
  await fromPage({ type: 'session.turn.start', sessionId: id, text: 'Try a rewrite' }, () => turns.some(turn => turn.text === 'Try a rewrite'))
  const first = await started('Try a rewrite')
  expect(first.folder).toBe(path)
  const call = (args: object) => fetch(first.server.url, { method: 'POST', headers: { ...first.server.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worktree_move', arguments: args } }) })
    .then(reply => reply.json()).then(reply => reply.result as { isError: boolean, content: { text: string }[] })
  expect((await call({ next: 'Go', base_branch: 'missing' })).content[0]!.text).toBe('This project has no branch named missing.')
  expect(await call({ next: 'Rewrite the parser', base_branch: 'main' })).toMatchObject({ isError: false })
  expect((await call({ next: 'Again' })).content[0]!.text).toContain('already moves to a worktree')
  expect(session(id).followUps.entries).toMatchObject([{ worktree: { baseBranch: 'main' } }])
  // Nothing moves while the agent still works in the project folder.
  expect(session(id).worktreePath).toBe('')
  await expect(send({ type: 'session.turn.steer', sessionId: id, turnId: 1, id: session(id).followUps.entries[0]!.id })).rejects.toThrow()
  writeFileSync(join(path, 'app.ts'), 'edited in the project\n')
  first.finish()

  const second = await started('Rewrite the parser')
  expect(second.folder).toBe(session(id).worktreePath)
  expect(second.folder).not.toBe(path)
  expect(second.resumed).toBe(session(id).turns[0]!.boundProviderSessionId)
  expect(readFileSync(join(second.folder, 'app.ts'), 'utf8')).toBe('one\n')
  expect(git(second.folder, 'branch', '--show-current')).toBe('harness/session-' + id)
  writeFileSync(join(second.folder, 'new.ts'), 'two\n')
  second.finish()
  await until(() => session(id).state === 'idle')
  expect(readFileSync(join(path, 'app.ts'), 'utf8')).toBe('edited in the project\n')
  expect(existsSync(join(path, 'new.ts'))).toBe(false)

  // Undo stays with the folder each turn changed.
  const [before, after] = [1, 2].map(turnId => session(id).checkpoints.find(point => point.turnId === turnId && point.kind === 'turn-start')!)
  await expect(send({ type: 'session.checkpoint.revert', sessionId: id, checkpointId: before!.id })).rejects.toThrow('has since moved to a worktree')
  await fromPage({ type: 'session.checkpoint.revert', sessionId: id, checkpointId: after!.id }, () => !existsSync(join(second.folder, 'new.ts')))
  expect(readFileSync(join(path, 'app.ts'), 'utf8')).toBe('edited in the project\n')
})

it('only moves a project thread that has no checkout of its own', async () => {
  const id = await open(project)
  const { call, turn } = await agent(id, 'Stay here')
  expect(await call('worktree_move', { next: 'Go' })).toBe('This project is not a Git repository, so it cannot have worktrees.')
  expect(session(id).followUps.entries).toHaveLength(0)
  turn.finish()
})
