import type { ClientCommand, InternalCommand } from '../../packages/contract/src/index'
import { Database } from 'bun:sqlite'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '../../packages/engine/src/index'
import { serve } from '../../packages/server/src/server'

interface FixtureThread {
  title: string
  project: string
  driver: 'claude' | 'codex'
  /** How its one turn ends. A thread without one was never started. */
  turn?: 'done' | 'question' | 'approval' | 'working' | 'failed'
  issue?: boolean
  pullRequest?: boolean
  pinned?: boolean
  read?: boolean
  /** Hours since it last did anything. */
  age?: number
}

const threads: FixtureThread[] = [
  { title: 'Photo import', project: 'recipes', driver: 'claude', turn: 'done', read: true, age: 26 },
  { title: 'Search filters', project: 'recipes', driver: 'claude', turn: 'done', read: true, issue: true, age: 0.77 },
  { title: 'Ideas for v2', project: 'portfolio', driver: 'claude', turn: 'done', read: true, pinned: true, age: 50 },
  { title: 'Dark theme', project: 'portfolio', driver: 'claude', turn: 'working' },
  { title: 'Redesign home', project: 'portfolio', driver: 'claude', turn: 'done' },
  { title: 'Invoice export', project: 'payments-api', driver: 'codex', turn: 'done', read: true, issue: true, age: 16 },
  { title: 'Migrate database', project: 'payments-api', driver: 'codex', turn: 'approval', issue: true, pullRequest: true },
  { title: 'Login rate limit', project: 'payments-api', driver: 'codex', turn: 'working', issue: true, pullRequest: true },
  { title: 'Rain alerts', project: 'weather-app', driver: 'claude', turn: 'done', read: true, pullRequest: true, age: 4 },
  { title: 'Offline mode', project: 'weather-app', driver: 'codex', turn: 'done', issue: true, pullRequest: true, age: 0.2 },
  { title: 'Animated map', project: 'weather-app', driver: 'claude', turn: 'working' },
  { title: 'Split payments', project: 'velo-shop', driver: 'claude', turn: 'question', issue: true },
  { title: 'Mobile product page', project: 'velo-shop', driver: 'claude', turn: 'done', pullRequest: true, age: 0.1 },
  { title: 'Checkout totals', project: 'velo-shop', driver: 'codex', turn: 'failed', age: 3 },
]

/** A host with projects and threads in every state the sidebar draws. */
export async function serveSidebarFixture() {
  const root = mkdtempSync(join(tmpdir(), 'buddy-sidebar-'))
  const databasePath = join(root, 'fixture.sqlite')
  {
    using db = new Database(databasePath)
    db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
    db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
    db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  }
  // A stand-in agent, so a message sent here never starts one that is installed.
  const host = await serve({ port: 0, databasePath, resolveDriver: kind => ({
    kind,
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn() {
          yield { type: 'turn-complete', finalResponse: 'Understood.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }) })

  let next = 0
  async function send(command: ClientCommand | InternalCommand, at = Date.now()): Promise<number> {
    const id = `sidebar-${++next}`
    // Links to issues and pull requests are the server's own commands.
    if (command.type.startsWith('thread.')) await host.engine.dispatchInternal({ id, at, command })
    else await host.engine.dispatch({ id, at, command })
    return derivedId(id)
  }

  /** What an agent would have reported, without starting one. */
  async function playTurn(sessionId: number, ending: NonNullable<FixtureThread['turn']>, text: string, at: number): Promise<void> {
    await send({ type: 'session.turn.start', sessionId, text }, at)
    const turnId = host.engine.current.sessions.get(sessionId)!.turns.at(-1)!.id
    if (ending === 'working') return
    if (ending === 'question')
      return void await send({ type: 'thread.input.request', sessionId, turnId, questions: [{ id: 'split', question: 'Should a refund return to both cards?', kind: 'choice', allowOther: true, options: [{ value: 'both', label: 'Both cards' }, { value: 'first', label: 'Only the first card' }] }] }, at)
    if (ending === 'approval')
      return void await send({ type: 'thread.approval.request', sessionId, turnId, requestId: 'migrate', toolName: 'Bash', args: { command: 'bun run migrate' } }, at)
    if (ending === 'failed')
      return void await send({ type: 'thread.error', sessionId, turnId, message: 'The agent stopped unexpectedly.' }, at)
    await send({ type: 'thread.message.assistant.delta', sessionId, turnId, text: 'Both cards get their share back. The refund test covers a payment split across two cards.' }, at)
    await send({ type: 'thread.message.assistant.complete', sessionId, turnId }, at)
    await send({ type: 'thread.turn.complete', sessionId, turnId, tokensIn: 1200, tokensOut: 340, cost: 0 }, at)
  }

  const workspaces = new Map<string, number>()
  for (const project of ['velo-shop', 'weather-app', 'payments-api', 'portfolio', 'recipes']) {
    const path = join(root, project)
    mkdirSync(path)
    await send({ type: 'workspace.register', path, trusted: true })
    workspaces.set(project, [...host.engine.current.workspaces.values()].find(row => row.path.endsWith(project))!.id)
  }

  const ids = new Map<string, number>()
  for (const [index, thread] of threads.entries()) {
    const at = Date.now() - (thread.age ?? 0) * 3_600_000
    const sessionId = await send({ type: 'session.create', workspaceId: workspaces.get(thread.project)!, driverKind: thread.driver }, at)
    ids.set(thread.title, sessionId)
    await send({ type: 'session.organize', sessionId, action: 'rename', title: thread.title }, at)
    if (thread.pullRequest)
      await send({ type: 'thread.pull-request.link', sessionId, pullRequest: { repository: `fixture/${thread.project}`, number: index + 1, repositoryKey: `github.com/fixture/${thread.project}`, title: thread.title } }, at)
    if (thread.issue)
      await send({ type: 'thread.issue.set', sessionId, linked: true, issue: { tracker: 'github', repository: `fixture/${thread.project}`, number: index + 40 } }, at)
    if (thread.turn) await playTurn(sessionId, thread.turn, thread.title, at)
    if (thread.read) await send({ type: 'session.organize', sessionId, action: 'read' }, at)
    if (thread.pinned) await send({ type: 'session.organize', sessionId, action: 'pin' }, at)
    // The store stamps events with its own clock, so the age is set on the result.
    host.engine.current.sessions.get(sessionId)!.lastActivityAt = at
  }

  return {
    host, ids, send, workspaces,
    base: `http://127.0.0.1:${host.server.port}`,
    close() {
      host.stop()
      rmSync(root, { recursive: true, force: true })
    },
  }
}
