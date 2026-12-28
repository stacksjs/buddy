import type { ProviderEvent } from '../../packages/drivers/src/types'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId } from '../../packages/engine/src/index'
import { serve } from '../../packages/server/src/index'
import { prepareDatabase } from '../../packages/server/test/fixtures/host'

export const companionText = {
  title: 'Mend the north net',
  first: 'How is the net?',
  firstReply: 'Two holes near the float line.',
  ask: 'Mend them',
  detail: 'mend --holes 2',
  asked: 'Both holes are mended.',
  fresh: 'Count the floats',
  freshReply: 'There are nine floats.',
}

/** A host with one thread and an agent that asks before it works, for driving the real phone app. */
export async function startCompanionHost(port = 0) {
  const root = mkdtempSync(join(tmpdir(), 'harness-companion-app-'))
  const project = join(root, 'harbor')
  mkdirSync(project)
  prepareDatabase(join(root, 'host.sqlite'))
  let approval = Promise.withResolvers<boolean>()
  const decisions: boolean[] = []
  const host = await serve({
    port, databasePath: join(root, 'host.sqlite'), scratchDirectory: join(root, 'scratch'), remote: true, localTokenPath: join(root, 'token'),
    resolveDriver: kind => kind === 'claude' ? {
      kind,
      async probe() { return { status: 'ready' } },
      async create() {
        return {
          async *startTurn({ text }): AsyncIterable<ProviderEvent> {
            if (text === companionText.ask) {
              yield { type: 'approval-request', requestId: 'mend', toolName: 'Bash', args: { command: companionText.detail } }
              if (await approval.promise) yield { type: 'assistant-delta', text: companionText.asked }
            }
            else yield { type: 'assistant-delta', text: text === companionText.fresh ? companionText.freshReply : companionText.firstReply }
            yield { type: 'turn-complete', tokensIn: 1, tokensOut: 1, costMicros: 0 }
          },
          async respondApproval(_id, allowed) {
            decisions.push(allowed)
            approval.resolve(allowed)
            approval = Promise.withResolvers()
          },
          async interrupt() { approval.resolve(false) },
          async stop() { approval.resolve(false) },
        }
      },
    } : null,
  })
  const run = (id: string, command: Parameters<typeof host.engine.dispatch>[0]['command']) => host.engine.dispatch({ id, at: Date.now(), command })
  await run('host-name', { type: 'settings.update', changes: { hostName: 'Harbor Mac' } })
  await run('project', { type: 'workspace.register', path: project, trusted: true })
  await run('thread', { type: 'session.create', workspaceId: derivedId('project'), driverKind: 'claude' })
  const thread = derivedId('thread')
  await run('title', { type: 'session.organize', sessionId: thread, action: 'rename', title: companionText.title })
  // The engine only records a turn. Sent like a client's, it also reaches the agent.
  const sent = await fetch(`http://127.0.0.1:${host.server.port}/companion/commands`, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${host.access!.localToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'first-turn', command: { type: 'session.turn.start', sessionId: thread, text: companionText.first } }),
  })
  assert.equal(sent.status, 200, await sent.text())
  for (let tries = 0; host.engine.current.sessions.get(thread)!.turns[0]?.status !== 'complete'; tries++) {
    assert.ok(tries < 100, 'The first turn did not finish.')
    await Bun.sleep(50)
  }

  return {
    port: host.server.port!,
    /** A fresh code, since each works once and only for a short time. */
    code: () => host.access!.openPairing().code,
    /** What the host holds now, for the log of a run that failed. */
    describe: () => JSON.stringify([...host.engine.current.sessions.values()].map(session => ({ id: session.id, turns: session.turns.map(turn => [turn.status, turn.prompt, turn.response]) }))),
    /** What the host must hold once the walk-through is done. */
    check() {
      const { sessions, devices } = host.engine.current
      assert.deepEqual(decisions, [true])
      assert.equal(devices.size, 1)
      assert.deepEqual(sessions.get(thread)!.turns.map(turn => [turn.prompt, turn.response]), [
        [companionText.first, companionText.firstReply], [companionText.ask, companionText.asked],
      ])
      const started = [...sessions.values()].filter(session => session.id !== thread)
      assert.deepEqual(started.map(session => session.turns.map(turn => [turn.prompt, turn.response])), [[[companionText.fresh, companionText.freshReply]]])
    },
    async stop() {
      await host.stop()
      rmSync(root, { recursive: true, force: true })
    },
  }
}
