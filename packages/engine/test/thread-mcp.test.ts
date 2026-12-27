import type { Command } from '@harness/contract'
import { expect, it } from 'bun:test'
import { Engine, MemoryStore, reduce, threadMcpServers } from '../src/index'

it('lets a thread differ from its profile and follow it again', async () => {
  const engine = new Engine({ store: new MemoryStore(), reducer: reduce })
  await engine.hydrate()
  let next = 0
  const send = (command: Command) => engine.dispatch({ id: `mcp-${++next}`, at: next, command })
  await send({ type: 'profile.create', name: 'Work' })
  const profileId = [...engine.current.profiles.keys()][0]!
  await send({ type: 'workspace.add', profileId, path: '/srv/app' })
  const workspaceId = [...engine.current.workspaces.keys()][0]!
  await send({ type: 'workspace.trust', workspaceId, trusted: true })
  for (const name of ['tracker', 'database']) await send({ type: 'mcp.add', profileId, name, transport: 'stdio', command: name })
  await send({ type: 'session.create', workspaceId, driverKind: 'claude' })
  const session = () => [...engine.current.sessions.values()][0]!
  const names = () => threadMcpServers(engine.current, session()).filter(server => server.enabled).map(server => server.name)
  expect(names()).toEqual(['tracker', 'database'])

  await send({ type: 'session.mcp.set', sessionId: session().id, name: 'tracker', enabled: false })
  expect(names()).toEqual(['database'])
  expect(session().mcpServers).toEqual({ tracker: false })

  // Choosing what the profile already says keeps nothing, so a later change there still counts.
  await send({ type: 'session.mcp.set', sessionId: session().id, name: 'tracker', enabled: true })
  expect(session().mcpServers).toBeUndefined()
  await send({ type: 'mcp.setEnabled', profileId, name: 'database', enabled: false })
  expect(names()).toEqual(['tracker'])

  await send({ type: 'session.mcp.set', sessionId: session().id, name: 'database', enabled: true })
  await send({ type: 'mcp.remove', profileId, name: 'database' })
  expect(session().mcpServers).toBeUndefined()
  expect(send({ type: 'session.mcp.set', sessionId: session().id, name: 'database', enabled: true })).rejects.toThrow('no MCP server named database')
})
