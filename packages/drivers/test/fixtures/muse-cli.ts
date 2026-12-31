/**
 * A stand-in for `muse`, in two modes.
 *
 * With MUSE_RECORDING it replays a recorded session, and fails as soon as the
 * driver sends something the recording did not. Without it, a prompt that is a
 * JSON array is a script: objects are notifications to send, `await <method>`
 * waits for the driver, and `exit` ends the process.
 */
import { appendFileSync, readFileSync } from 'node:fs'
import process from 'node:process'

const { MUSE_RECORDING, MUSE_LOG, MUSE_CATALOG } = process.env
const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('muse 1.4.4')
  process.exit(0)
}

const log = (value: unknown): void => { if (MUSE_LOG) appendFileSync(MUSE_LOG, `${JSON.stringify(value)}\n`) }
const send = (frame: object): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`) }
log({ args, noAutoUpdate: process.env.MUSE_NO_AUTO_UPDATE })

const received: any[] = []
let wake: (() => void) | undefined
async function next(matches: (frame: any) => boolean = () => true): Promise<any> {
  for (;;) {
    const index = received.findIndex(matches)
    if (index >= 0) return received.splice(index, 1)[0]
    await new Promise<void>((resolve) => { wake = resolve })
  }
}
void (async () => {
  for await (const line of console) {
    const frame = JSON.parse(line)
    log(frame)
    received.push(frame)
    wake?.()
  }
  process.exit(0)
})()

async function replay(path: string): Promise<void> {
  const ids = new Map<string, string>()
  const requests = new Map<number, number>()
  for (const line of readFileSync(path, 'utf8').trim().split('\n')) {
    const { type, frame } = JSON.parse(line)
    if (type === 'receive') {
      const actual = await next()
      if (actual.method !== frame.method || (frame.method === undefined && actual.id !== frame.id)
        || (frame.params?.choiceId !== undefined && frame.params.choiceId !== actual.params.choiceId)) {
        log({ unexpected: actual, wanted: frame })
        process.exit(3)
      }
      if (frame.method && frame.id !== undefined) requests.set(frame.id, actual.id)
      for (const key of ['sessionId', 'commandId'])
        if (frame.params?.[key]) ids.set(frame.params[key], actual.params[key])
    }
    else if (type === 'send') {
      let text = JSON.stringify(frame)
      for (const [recorded, actual] of ids) text = text.replaceAll(recorded, actual)
      const mapped = JSON.parse(text)
      send(mapped.method === undefined ? { ...mapped, id: requests.get(frame.id) } : mapped)
    }
  }
}

async function scripted(): Promise<void> {
  let session = ''
  for (;;) {
    const { id, method, params } = await next(frame => frame.method !== undefined)
    const reply = (result: object): void => send({ id, result })
    if (method === 'initialize') reply({ schema: { version: 1 }, grantedCapabilities: params.capabilities.requestedCapabilities })
    else if (method === 'model/list') reply(JSON.parse(MUSE_CATALOG ?? '{"providerId":"meta","models":[]}'))
    else if (method === 'session/start') {
      session = params.sessionId
      reply({ session: { sessionId: session, modelId: params.modelId ?? 'muse-default' } })
    }
    else if (method === 'session/resume') {
      session = params.sessionId
      if (session === 'gone') send({ id, error: { code: -32004, message: 'No such session', data: { kind: 'sessionNotFound' } } })
      else reply({ session: { sessionId: session, modelId: 'muse-default' } })
    }
    else if (method === 'session/compact') {
      reply({ commandId: params.commandId, status: session === 'short' ? 'noop' : 'accepted', reason: 'tooShort' })
      if (session !== 'short')
        send({ method: 'item/completed', params: { sessionId: session, item: { itemId: 'compact', kind: 'compaction', revision: 1, status: 'completed', outcome: 'compacted' } } })
    }
    else if (method === 'turn/start') {
      const turn = params.commandId
      reply({ commandId: turn, status: 'accepted', turnId: turn })
      const emit = (name: string, extra: object): void => send({ method: name, params: { sessionId: session, ...extra } })
      emit('turn/started', { turnId: turn })
      const text = params.input[0].text ?? ''
      if (text.startsWith('['))
        for (const step of JSON.parse(text)) {
          if (step === 'exit') process.exit(1)
          else if (typeof step === 'string') {
            const wanted = step.slice('await '.length)
            const request = await next(frame => frame.method === wanted)
            send({ id: request.id, result: { status: 'accepted', turnId: turn } })
          }
          else {
            const { method: name, ...extra } = JSON.parse(JSON.stringify(step).replaceAll('$turn', turn))
            emit(name, extra)
          }
        }
      else {
        emit('item/completed', { item: { itemId: `reply-${turn}`, kind: 'agentMessage', revision: 1, status: 'completed', text: 'ok' } })
        emit('turn/completed', { turnId: turn, terminal: 'completed' })
      }
    }
    else if (id !== undefined) reply({ status: 'accepted' })
  }
}

await (MUSE_RECORDING ? replay(MUSE_RECORDING) : scripted())
