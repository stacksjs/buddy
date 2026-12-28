import type { Command } from '@harness/contract'
import { expect, it } from 'bun:test'
import { Engine, MemoryStore, reduce } from '../src/index'

it('hides a skill from one thread and its later forks', async () => {
  const engine = new Engine({ store: new MemoryStore(), reducer: reduce })
  await engine.hydrate()
  let next = 0
  const send = (command: Command) => engine.dispatch({ id: `skill-${++next}`, at: next, command })
  await send({ type: 'workspace.register', path: '/srv/app', trusted: true })
  const workspaceId = [...engine.current.workspaces.keys()][0]!
  for (const driverKind of ['codex', 'codex', 'pi'] as const) await send({ type: 'session.create', workspaceId, driverKind })
  const [first, second, other] = [...engine.current.sessions.keys()] as [number, number, number]
  const hidden = (id: number) => engine.current.sessions.get(id)!.hiddenSkills

  await send({ type: 'session.skill.set', sessionId: first, name: 'net-mend', enabled: false })
  await send({ type: 'session.skill.set', sessionId: first, name: 'plugin:tide', enabled: false })
  const { events } = await send({ type: 'session.skill.set', sessionId: first, name: 'net-mend', enabled: false })
  expect(events).toEqual([])
  expect(hidden(first)).toEqual(['net-mend', 'plugin:tide'])
  expect(hidden(second)).toBeUndefined()

  await send({ type: 'session.skill.set', sessionId: first, name: 'net-mend', enabled: true })
  expect(hidden(first)).toEqual(['plugin:tide'])
  await send({ type: 'session.skill.set', sessionId: first, name: 'plugin:tide', enabled: true })
  expect(hidden(first)).toBeUndefined()

  await expect(send({ type: 'session.skill.set', sessionId: other, name: 'net-mend', enabled: false })).rejects.toThrow('Only Claude Code and Codex')
  for (const name of ['', 'two words', '$net', 'a'.repeat(101)]) await expect(send({ type: 'session.skill.set', sessionId: first, name, enabled: false })).rejects.toThrow('Choose a skill.')
})
