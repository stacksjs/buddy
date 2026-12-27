import type { Driver } from '@harness/drivers'
import type { HarnessServer } from '../src/server'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { derivedId, emptyState, SqliteStore } from '@harness/engine'
import { credentialFrom } from '../src/access'
import { sanitizeDiagnosticText } from '../src/feedback'
import { enableForgejoAutoMerge, listGitLabPipelineJobs } from '../src/forge-ci-automerge'
import { JiraCloudClient } from '../src/jira-issues'
import { checkProviderPolicy, loadEffectivePolicy, mergePolicies, PolicyFileError } from '../src/managed-policy'
import { OperationStores } from '../src/operations-http'
import { serve } from '../src/server'
import { usageWorkspace } from '../src/usage'
import { prepareDatabase, TestClient } from './fixtures/host'

let dir: string
let databasePath: string
let host: HarnessServer | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-security-'))
  databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
})

afterEach(async () => {
  await host?.stop()
  host = undefined
  rmSync(dir, { recursive: true, force: true })
})

/** `fetch` will not send a Host of our choosing. */
function requestAs(hostHeader: string, path = '/'): Promise<number> {
  return new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port: host!.server.port, path, headers: { host: hostHeader } }, (response) => {
      response.resume()
      resolve(response.statusCode!)
    }).on('error', reject).end()
  })
}

describe('agent sign-in', () => {
  it('runs the host command for a known agent and nothing the page sends', async () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'fx'), '#!/bin/sh\necho "signing in with $1"\nread code\necho "code was $code"\n', { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      host = await serve({ port: 0, databasePath, policy: () => mergePolicies(null, { blockedProviders: ['cursor'] }) })
      const client = await TestClient.connect(`ws://127.0.0.1:${host.server.port}/ws`)
      let output = ''
      const outputUntil = async (text: string) => {
        while (!output.includes(text)) {
          const frame = await client.until('term-data', 'term-exit')
          if (frame.t !== 'term-data') throw new Error(`${frame.t} before "${text}" in ${output}`)
          output += frame.data
        }
      }

      for (const login of ['rm -rf ~', 'constructor', 'cursor']) {
        client.send({ t: 'term-open', login })
        expect(await client.until('term-opened', 'term-error')).toMatchObject({ t: 'term-error' })
      }

      client.send({ t: 'term-open', login: 'fx', cols: 80, rows: 24 })
      const opened = await client.until('term-opened')
      await outputUntil('signing in with login')
      client.send({ t: 'term-input', termId: opened.termId, data: '1234\r' })
      await outputUntil('code was 1234')
      expect(await client.until('term-exit')).toMatchObject({ code: 0 })
    }
    finally {
      process.env.PATH = path
    }
  }, 15_000)
})

describe('managed policy', () => {
  const files = () => ({ managedPath: join(dir, 'managed.json'), userPath: join(dir, 'user.json') })

  it('is applied by the host, not only reported', async () => {
    const policy = mergePolicies(null, { blockedProviders: ['cursor'], allowRemoteAccess: false })
    await expect(serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'token'), policy: () => policy }))
      .rejects.toThrow('does not allow remote access')

    let launched = 0
    const driver: Driver = {
      kind: 'cursor',
      async probe() { return { status: 'ready' } },
      async create() {
        launched++
        throw new Error('must not start')
      },
    }
    host = await serve({ port: 0, databasePath, policy: () => policy, resolveDriver: () => driver })
    const client = await TestClient.connect(`ws://127.0.0.1:${host.server.port}/ws`)
    const dispatch = (id: string, command: object) => {
      client.send({ t: 'dispatch', envelope: { id, at: 1, command } })
      return client.until('dispatched', 'rejected')
    }
    const workspaceId = derivedId('workspace')
    await dispatch('profile', { type: 'profile.create', name: 'Fixture' })
    await dispatch('workspace', { type: 'workspace.add', profileId: derivedId('profile'), path: dir })
    await dispatch('trust', { type: 'workspace.trust', workspaceId, trusted: true })
    expect(await dispatch('blocked', { type: 'session.create', workspaceId, driverKind: 'cursor' }))
      .toMatchObject({ t: 'rejected', message: 'The policy managed on this machine does not allow cursor.' })
    expect(await dispatch('allowed', { type: 'session.create', workspaceId, driverKind: 'claude' })).toMatchObject({ t: 'dispatched' })

    // A thread that predates the policy is refused at launch.
    policy.blockedProviders = ['claude']
    const session = [...host.engine.current.sessions.values()][0]!
    await dispatch('turn', { type: 'session.turn.start', sessionId: session.id, text: 'Hello' })
    for (let i = 0; i < 50 && !session.lastError; i++) await Bun.sleep(10)
    expect(session.lastError).toBe('The policy managed on this machine does not allow claude.')
    expect(launched).toBe(0)
    client.close()
  })

  it('refuses a file it cannot apply instead of allowing everything', () => {
    const { managedPath, userPath } = files()
    expect(loadEffectivePolicy({ managedPath, userPath, env: {} }).filesLoaded).toEqual([])
    for (const [text, problem] of [
      ['{ "allowRemoteAccess": false', 'not valid JSON'],
      ['[]', 'must contain a JSON object'],
      ['{ "allowRemoteAccess": "false" }', '"allowRemoteAccess" must be true or false'],
      ['{ "blockedProviders": "cursor" }', '"blockedProviders" must be a list'],
    ] as const) {
      writeFileSync(managedPath, text)
      expect(() => loadEffectivePolicy({ managedPath, userPath, env: {} })).toThrow(PolicyFileError)
      expect(() => loadEffectivePolicy({ managedPath, userPath, env: {} })).toThrow(problem)
    }
  })

  it('cannot be replaced by an environment variable or loosened by the user', () => {
    const { managedPath, userPath } = files()
    const other = join(dir, 'other.json')
    writeFileSync(other, JSON.stringify({ allowedProviders: ['pi'] }))
    const load = () => loadEffectivePolicy({ managedPath, userPath, env: { HARNESS_POLICY_PATH: other } })
    expect(load().allowedProviders).toEqual(['pi'])

    writeFileSync(managedPath, JSON.stringify({ allowedProviders: ['claude', 'codex'] }))
    writeFileSync(userPath, JSON.stringify({ allowedProviders: ['claude', 'cursor'] }))
    expect(load().allowedProviders).toEqual(['claude'])
    expect(checkProviderPolicy(load(), 'cursor').allowed).toBe(false)
  })
})

describe('requests', () => {
  it('answers a local host only by a local name', async () => {
    host = await serve({ port: 0, databasePath })
    const { port } = host.server
    expect(await requestAs(`127.0.0.1:${port}`, '/health')).toBe(200)
    expect(await requestAs(`localhost:${port}`, '/health')).toBe(200)
    // What a browser sends once an attacker's domain resolves to this machine.
    for (const path of ['/', '/health', '/usage', '/_stx/x.js', '/ws'])
      expect(await requestAs(`rebind.example:${port}`, path)).toBe(403)
  })

  it('ignores a malformed cookie and limits the pairing form', async () => {
    expect(credentialFrom(new Request('http://127.0.0.1/', { headers: { cookie: 'a=1; harness_token=%E0%A4%A' } }))).toBeNull()
    expect(credentialFrom(new Request('http://127.0.0.1/', { headers: { cookie: 'a=1; harness_token=a%2Bb' } }))).toBe('a+b')

    host = await serve({ port: 0, remote: true, databasePath, localTokenPath: join(dir, 'token') })
    const base = `http://127.0.0.1:${host.server.port}`
    const page = await fetch(base + '/', { headers: { cookie: 'harness_token=%E0%A4%A' }, redirect: 'manual' })
    expect(page.status).toBeLessThan(500)
    const pair = (code: string) => fetch(base + '/pair', { method: 'POST', body: new URLSearchParams({ code }), redirect: 'manual' })
    expect((await pair('x'.repeat(64 * 1024))).status).toBe(400)
    expect((await pair(host.access!.openPairing().code)).status).toBe(303)
  })
})

it('keeps a credential from following a redirect', async () => {
  let leaked = 0
  const elsewhere = Bun.serve({ port: 0, fetch() { leaked++; return new Response('[]') } })
  const forge = Bun.serve({ port: 0, fetch: () => Response.redirect(`http://127.0.0.1:${elsewhere.port}/collect`, 302) })
  const base = `http://127.0.0.1:${forge.port}`
  try {
    const results = await Promise.allSettled([
      listGitLabPipelineJobs({ host: base, projectPath: 'a/b', token: 'glpat-fixture' }, 1),
      enableForgejoAutoMerge({ baseUrl: base, owner: 'a', repo: 'b', token: 'fixture' }, 1),
    ])
    for (const result of results)
      expect(String((result as PromiseRejectedResult).reason)).toContain(`redirected this request to http://127.0.0.1:${elsewhere.port}`)
    const jira = new JiraCloudClient({ siteUrl: 'https://fixture.atlassian.net', email: 'a@b.test', apiToken: 'x', fetch: ((_url: string, init: RequestInit) => {
      expect(init.redirect).toBe('manual')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      return Promise.reject(new DOMException('late', 'TimeoutError'))
    }) as unknown as typeof fetch })
    await expect(jira.searchIssues()).rejects.toThrow('Jira did not answer within 15 seconds.')
    expect(leaked).toBe(0)
  }
  finally {
    forge.stop(true)
    elsewhere.stop(true)
  }
})

it('removes secrets from diagnostics but keeps the message readable', () => {
  const secret = 'Zx9fixtureValue42'
  for (const text of [
    `OPENAI_API_KEY=${secret}`, `export DB_PASSWORD="${secret}"`, `{"client_secret": "${secret}"}`, `aws_secret_access_key = ${secret}`,
    `tool --api-key ${secret} --verbose`, `https://api.test/v1?access_token=${secret}&page=2`, `Authorization: Basic ${secret}==`,
    `postgres://admin:${secret}@db.test/app`, `redis://:${secret}@cache.test`, `Set-Cookie: ${secret}`,
    `-----BEGIN RSA PRIVATE KEY-----\n${secret}\n-----END RSA PRIVATE KEY-----`, `github_pat_${secret}${secret}`, `AKIAABCDEFGHIJKLMNOP ${'sk-ant-' + secret}`,
    `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI${secret}.sig`,
  ]) expect(sanitizeDiagnosticText(text)).not.toContain(secret)
  expect(sanitizeDiagnosticText('AKIAABCDEFGHIJKLMNOP')).toBe('[REDACTED_TOKEN]')
  expect(sanitizeDiagnosticText('Mail pat@example.test from C:\\Users\\pat\\app or /home/pat/app')).toBe('Mail [EMAIL] from ~\\app or ~/app')
  const plain = 'The password field failed after 3 tokens. The key point: reload the monkey page.'
  expect(sanitizeDiagnosticText(plain)).toBe(plain)
})

it('keeps widgets and saved views inside their profile', () => {
  const stores = new OperationStores(databasePath)
  try {
    const element = { type: 'text', text: 'Mine' }
    const widget = stores.widgets.upsert(1, { title: 'Mine', elements: [element] })
    expect(() => stores.widgets.upsert(2, { id: widget.id, title: 'Taken', elements: [element] })).toThrow('belongs to another profile')
    expect(stores.widgets.upsert(1, { id: widget.id, title: 'Renamed', elements: [element] }).title).toBe('Renamed')
    const view = stores.savedViews.save(1, { name: 'Mine', filter: {} })
    expect(() => stores.savedViews.save(2, { id: view.id, name: 'Taken', filter: {} })).toThrow('belongs to another profile')
    expect(stores.savedViews.save(1, { id: view.id, name: 'Renamed', filter: {} }).name).toBe('Renamed')
  }
  finally { stores.close() }
})

it('reads native history only after the user allows it', async () => {
  const claude = join(dir, 'claude')
  mkdirSync(join(claude, 'projects'), { recursive: true })
  const at = new Date().toISOString()
  writeFileSync(join(claude, 'projects', 'one.jsonl'), JSON.stringify({
    type: 'assistant', sessionId: 's', timestamp: at, requestId: 'r',
    message: { id: 'm', model: 'fixture-native', usage: { input_tokens: 10, output_tokens: 5 } },
  }) + '\n')
  host = await serve({ port: 0, databasePath, usageHistoryHomes: { claude, codex: join(dir, 'none') } })
  const base = `http://127.0.0.1:${host.server.port}`
  const allow = (granted: boolean) => fetch(base + '/api/usage/consent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'claude', scope: 'usage-history', granted }),
  })
  const page = async () => (await fetch(base + '/usage?metric=tokens')).text()
  const before = await page()
  expect(before).toContain('data-history-source="claude"')
  expect(before).not.toContain('fixture-native')
  expect((await allow(true)).status).toBe(200)
  expect(await page()).toContain('fixture-native')
  expect((await allow(false)).status).toBe(200)
  expect(await page()).not.toContain('fixture-native')

  const store = new SqliteStore(databasePath)
  try { expect(usageWorkspace(store, emptyState(), new URLSearchParams()).historySources.map(source => source.enabled)).toEqual([false, false]) }
  finally { store.close() }
}, 30_000)
