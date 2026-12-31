import type { ProviderEvent } from '@harness/drivers'
import { derivedId } from '@harness/engine'
import { Database } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '../src/server'
import { batchText } from '../src/text-batches'
import { prepareDatabase } from './fixtures/host'

const delta = (text: string): ProviderEvent => ({ type: 'assistant-delta', text })
const collect = async (events: AsyncIterable<ProviderEvent>, interval?: number) => {
  const seen: ProviderEvent[] = []
  for await (const event of batchText(events, interval)) seen.push(event)
  return seen
}

it('sends the first text at once and joins what follows', async () => {
  const seen = await collect((async function* () {
    for (const letter of 'abcdef') yield delta(letter)
  })(), 1000)
  expect(seen).toEqual([delta('a'), delta('bcdef')])
})

it('keeps text ahead of the event that follows it', async () => {
  const notice: ProviderEvent = { type: 'resume-unavailable' }
  const seen = await collect((async function* () {
    yield delta('a')
    yield delta('b')
    yield delta('c')
    yield notice
    yield delta('d')
    yield delta('e')
  })(), 1000)
  expect(seen).toEqual([delta('a'), delta('bc'), notice, delta('de')])
})

it('sends waiting text while the agent is quiet', async () => {
  const quiet = Promise.withResolvers<void>()
  const events = batchText((async function* () {
    yield delta('a')
    yield delta('b')
    await quiet.promise
    yield delta('c')
  })(), 10)
  expect((await events.next()).value).toEqual(delta('a'))
  expect((await events.next()).value).toEqual(delta('b'))
  quiet.resolve()
  expect((await events.next()).value).toEqual(delta('c'))
  expect((await events.next()).done).toBe(true)
})

it('keeps the text that came before a failure', async () => {
  const seen: ProviderEvent[] = []
  const run = async () => {
    for await (const event of batchText((async function* () {
      yield delta('a')
      yield delta('b')
      throw new Error('The agent stopped.')
    })(), 1000)) seen.push(event)
  }
  await expect(run()).rejects.toThrow('The agent stopped.')
  expect(seen).toEqual([delta('a'), delta('b')])
})

it('closes the agent when the reader stops, even while it is quiet', async () => {
  let closed = false
  const quiet = Promise.withResolvers<void>()
  const source = async function* () {
    try {
      yield delta('a')
      yield delta('b')
      await quiet.promise
      yield delta('c')
    }
    finally { closed = true }
  }
  let count = 0
  for await (const event of batchText(source(), 10)) {
    expect(event.type).toBe('assistant-delta')
    if (++count === 2) break
  }
  quiet.resolve()
  await Bun.sleep(5)
  expect(closed).toBe(true)
})

it('saves a fast reply whole, in far fewer rows than it arrived in', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-text-batches-')))
  const databasePath = join(folder, 'test.sqlite')
  prepareDatabase(databasePath)
  const pieces = Array.from({ length: 400 }, (_, index) => `${index} `)
  const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn() {
          for (const piece of pieces) {
            yield delta(piece)
            await Bun.sleep(1)
          }
          yield { type: 'turn-complete', finalResponse: pieces.join(''), tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }) })
  try {
    const send = (id: string, command: Parameters<typeof host.engine.dispatch>[0]['command']) => host.engine.dispatch({ id, at: Date.now(), command })
    await send('batch-project', { type: 'workspace.register', path: folder, trusted: true })
    await send('batch-thread', { type: 'session.create', workspaceId: derivedId('batch-project'), driverKind: 'claude' })
    const sessionId = derivedId('batch-thread')
    await send('batch-turn', { type: 'session.turn.start', sessionId, text: 'Count' })
    const turn = () => host.engine.current.sessions.get(sessionId)!.turns.at(-1)!
    await host.runtime.runTurn(sessionId, turn().id, 'Count')
    expect(turn()).toMatchObject({ status: 'complete', response: pieces.join('') })
    const database = new Database(databasePath, { readonly: true })
    const { rows } = database.query("select count(*) as rows from events where type = 'assistant.delta'").get() as { rows: number }
    database.close()
    expect(rows).toBeGreaterThan(1)
    expect(rows).toBeLessThan(pieces.length / 4)
  }
  finally {
    await host.stop()
    rmSync(folder, { recursive: true, force: true })
  }
})
