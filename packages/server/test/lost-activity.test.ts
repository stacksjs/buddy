import type { Driver, ProviderEvent, StartTurnInput } from '@harness/drivers'
import type { HarnessServer } from '../src/server'
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '@harness/engine'
import { serve } from '../src/server'
import { prepareDatabase, TestClient } from './fixtures/host'

let dir: string
let databasePath: string
let host: HarnessServer | undefined
let client: TestClient

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-lost-'))
  databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
})

afterEach(async () => {
  client?.close()
  await host?.stop()
  host = undefined
  rmSync(dir, { recursive: true, force: true })
})

async function start(turn: (input: StartTurnInput) => AsyncIterable<ProviderEvent>, kind: Driver['kind'] = 'cursor') {
  const driver: Driver = {
    kind,
    async probe() { return { status: 'ready' } },
    async create() { return { startTurn: turn, async interrupt() {}, async respondApproval() {}, async stop() {} } },
  }
  host = await serve({ port: 0, databasePath, resolveDriver: () => driver })
  client = await TestClient.connect(`ws://127.0.0.1:${host.server.port}/ws`)
}

async function dispatch(id: string, command: object) {
  client.send({ t: 'dispatch', envelope: { id, at: 1, command } })
  expect(await client.until('dispatched', 'rejected')).toMatchObject({ t: 'dispatched' })
}

async function openThread() {
  await dispatch('profile', { type: 'profile.create', name: 'Fixture' })
  await dispatch('workspace', { type: 'workspace.add', profileId: derivedId('profile'), path: dir })
  await dispatch('trust', { type: 'workspace.trust', workspaceId: derivedId('workspace'), trusted: true })
  await dispatch('thread', { type: 'session.create', workspaceId: derivedId('workspace'), driverKind: 'cursor' })
}

const session = () => host!.engine.current.sessions.get(derivedId('thread'))!

async function say(id: string, text: string) {
  await dispatch(id, { type: 'session.turn.start', sessionId: derivedId('thread'), text })
  for (let i = 0; i < 300 && session().state === 'running'; i++) await Bun.sleep(10)
}

const done: ProviderEvent = { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }

it('carries the history into a new conversation when the agent lost the saved one', async () => {
  const inputs: StartTurnInput[] = []
  async function* turn(input: StartTurnInput): AsyncIterable<ProviderEvent> {
    inputs.push(input)
    if (input.providerSessionId === 'first') return yield { type: 'resume-unavailable' }
    if (!input.providerSessionId) yield { type: 'session-bound', providerSessionId: inputs.length === 1 ? 'first' : 'second' }
    yield { type: 'assistant-delta', text: 'The answer is teal.' }
    yield done
  }
  await start(turn)
  await openThread()
  await say('one', 'Pick a color.')
  expect(session().providerSessionId).toBe('first')

  // A new host has no live agent, so it has to reopen the saved conversation.
  client.close()
  await host!.stop()
  await start(turn)
  await say('two', 'Which color was it?')
  expect(inputs).toHaveLength(3)
  expect(inputs[1]).toMatchObject({ providerSessionId: 'first' })
  expect(inputs[2]!.providerSessionId).toBeUndefined()
  expect(inputs[2]!.text).toContain('The answer is teal.')
  expect(inputs[2]!.text).toContain('Which color was it?')
  expect(session()).toMatchObject({ state: 'idle', providerSessionId: 'second', handoff: { pending: false } })
  expect(session().notices).toEqual(['Cursor could not reopen its saved conversation. Harness started a new one and gave it this thread\'s history.'])

  await say('three', 'Thanks.')
  expect(inputs[3]).toMatchObject({ providerSessionId: 'second', text: 'Thanks.' })
  expect(session().notices).toBeUndefined()
})

it('reports activity the database refused instead of losing it quietly', async () => {
  const errors = spyOn(console, 'error').mockImplementation(() => {})
  const db = new Database(databasePath)
  try {
    await start(async function* () {
      yield { type: 'session-bound', providerSessionId: 'only' }
      db.exec("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk is full'); END")
      yield { type: 'assistant-delta', text: 'Lost.' }
      yield { type: 'assistant-delta', text: 'Also lost.' }
      // Any other event sends waiting text on first, so it meets the refusal too.
      yield { type: 'context-usage', usage: { usedTokens: 1 } }
      db.exec('DROP TRIGGER refuse')
      yield { type: 'assistant-delta', text: 'Kept.' }
      yield done
    })
    await openThread()
    await say('one', 'Hello')
    expect(session().turns[0]!.response).toBe('Kept.')
    expect(session().notices).toEqual([expect.stringContaining('could not save some of this thread')])
    expect(errors.mock.calls.filter(([message]) => String(message).startsWith('[runtime] could not save'))).toHaveLength(1)
  }
  finally {
    errors.mockRestore()
    db.close()
  }
})
