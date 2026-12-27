/**
 * A profile's own answers to host settings, between the host and the project.
 *
 * The questions worth asking here are about precedence and about what the log
 * means when a scope has gone away: a project pin must beat its profile, a
 * profile pin must beat the host, and a scope that pinned nothing must keep
 * following whatever is above it rather than freezing at today's value.
 */

import type { Command, CommandEnvelope } from '@harness/contract'
import { defaultHostSettings } from '@harness/contract'
import { beforeEach, describe, expect, it } from 'bun:test'
import { Engine } from '../src/engine'
import { apply, emptyState, profileSettings, replay, workspaceSettings } from '../src/projections'
import { derivedId, reduce } from '../src/reducer'
import { MemoryStore } from '../src/store'

let clock = 1786000000000

function envelope(command: Command, id?: string): CommandEnvelope {
  return { id: id ?? `cmd_${++clock}`, command, at: clock }
}

async function bootedEngine(): Promise<{ engine: Engine, store: MemoryStore }> {
  const store = new MemoryStore()
  const engine = new Engine({ store, reducer: reduce })
  await engine.hydrate()
  return { engine, store }
}

/** Two profiles, each with a project, which is what profile scope is for. */
async function withProfiles(engine: Engine): Promise<{ client: number, personal: number, api: number, notes: number }> {
  const clientCmd = envelope({ type: 'profile.create', name: 'Client work' })
  await engine.dispatch(clientCmd)
  const personalCmd = envelope({ type: 'profile.create', name: 'Personal' })
  await engine.dispatch(personalCmd)
  const client = derivedId(clientCmd.id)
  const personal = derivedId(personalCmd.id)

  const apiCmd = envelope({ type: 'workspace.add', profileId: client, path: '/tmp/api' })
  await engine.dispatch(apiCmd)
  const notesCmd = envelope({ type: 'workspace.add', profileId: personal, path: '/tmp/notes' })
  await engine.dispatch(notesCmd)
  return { client, personal, api: derivedId(apiCmd.id), notes: derivedId(notesCmd.id) }
}

beforeEach(() => {
  clock = 1786000000000
})

describe('profile settings scope', () => {
  it('records the profile as the scope and leaves the host and the other profile alone', async () => {
    const { engine } = await bootedEngine()
    const { client, personal } = await withProfiles(engine)

    const result = await engine.dispatch(envelope({
      type: 'settings.update',
      profileId: client,
      changes: { defaultDriver: 'codex' },
    }))

    expect(result.events[0]!.payload).toEqual({
      type: 'settings.updated',
      profileId: client,
      changes: { defaultDriver: 'codex' },
    })
    expect(engine.current.profiles.get(client)!.settings).toEqual({ defaultDriver: 'codex' })
    expect(engine.current.profiles.get(personal)!.settings).toBeUndefined()
    expect(engine.current.settings.defaultDriver).toBe(defaultHostSettings.defaultDriver)
  })

  it('carries the profile answer to its own projects and to no others', async () => {
    const { engine } = await bootedEngine()
    const { client, api, notes } = await withProfiles(engine)

    await engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex' } }))

    expect(workspaceSettings(engine.current, api).defaultDriver).toBe('codex')
    expect(workspaceSettings(engine.current, notes).defaultDriver).toBe(defaultHostSettings.defaultDriver)
    expect(profileSettings(engine.current, client).defaultDriver).toBe('codex')
  })

  it('lets a project answer against its profile, and the profile against the host', async () => {
    const { engine } = await bootedEngine()
    const { client, api } = await withProfiles(engine)

    await engine.dispatch(envelope({ type: 'settings.update', changes: { defaultDriver: 'cursor' } }))
    await engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex' } }))
    expect(workspaceSettings(engine.current, api).defaultDriver).toBe('codex')

    await engine.dispatch(envelope({ type: 'settings.update', workspaceId: api, changes: { defaultDriver: 'claude' } }))
    expect(workspaceSettings(engine.current, api).defaultDriver).toBe('claude')

    // Handing the project's answer back falls to the profile, not to the host.
    await engine.dispatch(envelope({
      type: 'settings.update',
      workspaceId: api,
      changes: {},
      inherit: ['defaultDriver'],
    }))
    expect(workspaceSettings(engine.current, api).defaultDriver).toBe('codex')

    // And handing the profile's answer back falls to the host.
    await engine.dispatch(envelope({
      type: 'settings.update',
      profileId: client,
      changes: {},
      inherit: ['defaultDriver'],
    }))
    expect(workspaceSettings(engine.current, api).defaultDriver).toBe('cursor')
    expect(engine.current.profiles.get(client)!.settings).toBeUndefined()
  })

  it('keeps each scope answering only for the keys it pins', async () => {
    const { engine } = await bootedEngine()
    const { client, api } = await withProfiles(engine)

    await engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex', terminalShell: 'den' } }))
    await engine.dispatch(envelope({ type: 'settings.update', workspaceId: api, changes: { defaultDriver: 'claude' } }))

    const inForce = workspaceSettings(engine.current, api)
    expect(inForce.defaultDriver).toBe('claude')
    expect(inForce.terminalShell).toBe('den')
    expect(inForce.followUpBehavior).toBe(defaultHostSettings.followUpBehavior)
  })

  it('refuses a command that names a project and a profile at once', async () => {
    const { engine } = await bootedEngine()
    const { client, api } = await withProfiles(engine)

    expect(engine.dispatch(envelope({
      type: 'settings.update',
      profileId: client,
      workspaceId: api,
      changes: { defaultDriver: 'codex' },
    }))).rejects.toThrow(/not both/)
  })

  it('refuses a profile this host does not have, and a change that moves nothing', async () => {
    const { engine } = await bootedEngine()
    const { client } = await withProfiles(engine)

    expect(engine.dispatch(envelope({ type: 'settings.update', profileId: 4242, changes: { defaultDriver: 'codex' } })))
      .rejects.toThrow(/not on this host/)
    await engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex' } }))
    expect(engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex' } })))
      .rejects.toThrow(/changes nothing/)
  })

  it('replays a profile answer, and drops one whose profile is gone', async () => {
    const { engine, store } = await bootedEngine()
    const { client } = await withProfiles(engine)

    await engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex' } }))
    expect(replay(await store.readAll()).profiles.get(client)!.settings).toEqual({ defaultDriver: 'codex' })

    const orphan = apply(emptyState(), {
      sessionId: 0,
      commandId: 'cmd_orphan',
      seq: 1,
      at: clock,
      payload: { type: 'settings.updated', profileId: 404, changes: { defaultDriver: 'codex' } },
    })
    expect(orphan.profiles.has(404)).toBe(false)
    expect(orphan.settings.defaultDriver).toBe(defaultHostSettings.defaultDriver)
  })

  it('drops a value this build stopped accepting rather than replaying it', async () => {
    const { engine, store } = await bootedEngine()
    const { client } = await withProfiles(engine)

    await engine.dispatch(envelope({ type: 'settings.update', profileId: client, changes: { defaultDriver: 'codex' } }))
    const poisoned = apply(replay(await store.readAll()), {
      sessionId: 0,
      commandId: 'cmd_retired',
      seq: 999,
      at: clock,
      payload: { type: 'settings.updated', profileId: client, changes: { defaultDriver: 'abacus' } as never },
    })
    expect(poisoned.profiles.get(client)!.settings).toEqual({ defaultDriver: 'codex' })
  })
})
