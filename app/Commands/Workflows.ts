import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { readLocalToken } from '@harness/server'
import { hostOrigin } from '../Support/engine'

type Options = { port?: number | string }
type StartOptions = Options & { input?: string, key?: string }

async function call(profile: string, path: string, options: Options, query: Record<string, string> = {}, body?: object) {
  try {
    const port = Number(options.port)
    if (options.port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Choose a host port between 1 and 65535.')
    if (!/^[1-9]\d*$/u.test(profile)) throw new Error('Use a profile ID from ./buddy profiles:list.')
    const url = new URL((options.port === undefined ? hostOrigin() : 'http://127.0.0.1:' + port) + '/workflows' + path)
    url.search = new URLSearchParams({ ...query, profile }).toString()
    const token = await readLocalToken()
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { ...(token && { authorization: 'Bearer ' + token }), ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    })
    const result = await response.json().catch(() => ({ error: 'host-request-failed' }))
    console.log(JSON.stringify(result, null, 2))
    if (!response.ok) process.exitCode = 1
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not reach the Harness host.')
    process.exitCode = 1
  }
}

export default function (cli: CLI) {
  cli.command('harness:workflow:start <profile> <name>', 'Start a workflow on the local Harness host')
    .option('--key [key]', 'Stable start key')
    .option('--input [json]', 'Workflow input as JSON')
    .option('--port [port]', 'Local Harness port')
    .action(async (profile: string, name: string, options: StartOptions) => {
      if (!options.key) {
        console.error('Supply a stable key with --key.')
        process.exitCode = 1
        return
      }
      let payload: unknown
      try { payload = JSON.parse(options.input ?? 'null') }
      catch {
        console.error('Supply valid JSON with --input.')
        process.exitCode = 1
        return
      }
      await call(profile, '/start', options, {}, { workflow: name, key: options.key, payload })
    })
  cli.command('harness:workflow:list <profile>', 'List workflow definitions and recent runs')
    .option('--port [port]', 'Local Harness port')
    .option('--include-skipped', 'Include skipped runs')
    .action((profile: string, options: Options & { includeSkipped?: boolean }) =>
      call(profile, '', options, options.includeSkipped ? { skipped: '1' } : {}))
  cli.command('harness:workflow:hooks <profile>', 'List secret webhook paths on the local Harness host')
    .option('--port [port]', 'Local Harness port')
    .action((profile: string, options: Options) => call(profile, '/hooks', options))
  cli.command('harness:workflow:questions <profile>', 'List open questions in a workflow profile')
    .option('--port [port]', 'Local Harness port')
    .action((profile: string, options: Options) => call(profile, '/questions', options))
  cli.command('harness:workflow:signal <profile> <value>', 'Send a JSON value to a run wait or workflow channel')
    .option('--run [id]', 'Workflow run ID')
    .option('--wait [name]', 'Wait or question name')
    .option('--workflow [name]', 'Workflow name for a channel')
    .option('--channel [name]', 'Workflow channel')
    .option('--key [key]', 'Stable signal ID for retries')
    .option('--port [port]', 'Local Harness port')
    .action((profile: string, raw: string, options: Options & { run?: string, wait?: string, workflow?: string, channel?: string, key?: string }) => {
      let value: unknown
      try { value = JSON.parse(raw) }
      catch {
        console.error('Supply a valid JSON value.')
        process.exitCode = 1
        return
      }
      return call(profile, '/signal', options, {}, {
        runId: options.run, wait: options.wait, workflow: options.workflow, channel: options.channel, key: options.key, value,
      })
    })
  cli.command('harness:workflow:show <profile> <run>', 'Show a workflow run and its steps')
    .option('--port [port]', 'Local Harness port')
    .action((profile: string, id: string, options: Options) => call(profile, '/run', options, { id }))
  cli.command('harness:workflow:resume <profile> <run>', 'Resume a workflow or retry failed cleanup')
    .option('--port [port]', 'Local Harness port')
    .action((profile: string, id: string, options: Options) => call(profile, '/resume', options, {}, { id }))
  cli.command('harness:workflow:cancel <profile> <run>', 'Cancel a workflow')
    .option('--port [port]', 'Local Harness port')
    .option('--reason [reason]', 'Reason to record on the cancelled run')
    .action((profile: string, id: string, options: Options & { reason?: string }) =>
      call(profile, '/cancel', options, {}, { id, reason: options.reason }))
}
