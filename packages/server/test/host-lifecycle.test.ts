import type { ClientCommand } from '@harness/contract'
import type { Driver, DriverConfig, ProviderInstance } from '@harness/drivers'
import type { HarnessServer } from '../src/server'
import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId, runningHost } from '@harness/engine'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

let dir: string
let databasePath: string
let host: HarnessServer | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-lifecycle-'))
  databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
})

afterEach(async () => {
  await host?.stop()
  rmSync(dir, { recursive: true, force: true })
})

it('refuses a second host on one database and frees it on stop', async () => {
  host = await serve({ port: 0, databasePath })
  const url = `http://127.0.0.1:${host.server.port}`
  expect(runningHost(databasePath).host?.url).toBe(url)
  await expect(serve({ port: 0, databasePath })).rejects.toThrow(`already running with this database at ${url}`)
  expect((await fetch(url + '/health')).status).toBe(200)

  void host.stop()
  // Released with the database, not when the last agent has gone.
  expect(runningHost(databasePath)).toEqual({ running: false })
  host = await serve({ port: 0, databasePath })
})

it('frees the database when starting fails', async () => {
  const taken = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('taken') })
  try {
    await expect(serve({ port: taken.port, databasePath })).rejects.toThrow()
    expect(runningHost(databasePath)).toEqual({ running: false })
  }
  finally { taken.stop(true) }
})

it('starts a turn without an MCP server it cannot configure, and waits for the agent on stop', async () => {
  const configs: DriverConfig[] = []
  let agentStopped = false
  const instance: ProviderInstance = {
    async *startTurn() { yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 } },
    async interrupt() {},
    async respondApproval() {},
    async stop() {
      await Bun.sleep(50)
      agentStopped = true
    },
  }
  const driver: Driver = {
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create(config) {
      configs.push(config)
      return instance
    },
  }
  host = await serve({ port: 0, databasePath, resolveDriver: () => driver })
  const send = (id: string, command: ClientCommand) => host!.engine.dispatch({ id, at: 1, command })
  const profileId = derivedId('profile')
  const workspaceId = derivedId('workspace')
  await send('profile', { type: 'profile.create', name: 'Fixture' })
  await send('workspace', { type: 'workspace.add', profileId, path: dir })
  await send('trust', { type: 'workspace.trust', workspaceId, trusted: true })
  await send('good', { type: 'mcp.add', profileId, name: 'files', transport: 'stdio', command: 'mcp-files' })
  await send('bad', { type: 'mcp.add', profileId, name: 'github', transport: 'http', url: 'https://mcp.example.test', headers: { Authorization: 'Bearer ${HARNESS_FIXTURE_UNSET}' } })
  await send('session', { type: 'session.create', workspaceId, driverKind: 'claude' })
  const session = [...host.engine.current.sessions.values()][0]!
  await send('turn', { type: 'session.turn.start', sessionId: session.id, text: 'Hello' })
  await host.runtime.runTurn(session.id, session.turns[0]!.id, 'Hello')

  expect(session.turns[0]!.status).toBe('complete')
  expect(session.lastError).toBeUndefined()
  expect(configs[0]!.mcpServers?.map(server => server.name)).toEqual(['files'])
  expect(session.notices).toEqual(['Continuing without the MCP server "github". Harness could not read ${HARNESS_FIXTURE_UNSET} on its host.'])

  await send('turn-2', { type: 'session.turn.start', sessionId: session.id, text: 'Again' })
  expect(session.notices).toBeUndefined()

  await host.stop()
  expect(agentStopped).toBe(true)
}, 20_000)
