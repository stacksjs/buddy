import { describe, expect, it } from 'bun:test'
import type { McpServer } from '../src/mcp'
import { resolveForDriver } from '../src/mcp'

/**
 * The security property these mostly protect: a live credential must never
 * reach the event log. The log is plaintext SQLite that exists to be replayed
 * and inspected, so a token written into it is a token you cannot take back.
 */

const stdio = (over: Partial<McpServer> = {}): McpServer => ({
  name: 'files', transport: 'stdio', command: 'mcp-files', enabled: true, ...over,
})

const resolve = (servers: McpServer[], env: Record<string, string> = {}) => resolveForDriver(servers, { env })
const missing = async (server: McpServer, env: Record<string, string> = {}) =>
  (await resolve([server], env)).unavailable.flatMap(entry => entry.missing.map(ref => ref.raw)).sort()

describe('reporting what is missing', () => {
  it('names every unset variable a server needs', async () => {
    // The actionable message. Without it the failure surfaces from inside the
    // MCP server as an auth error, which sends you to the wrong place.
    const server = stdio({ env: { TOKEN: '${GITHUB_TOKEN}' }, args: ['--key', '${API_KEY}', '--again', '${API_KEY}'] })
    expect(await missing(server)).toEqual(['${API_KEY}', '${GITHUB_TOKEN}'])
  })

  it('says nothing when the environment has them', async () => {
    expect(await missing(stdio({ env: { TOKEN: '${GITHUB_TOKEN}' } }), { GITHUB_TOKEN: 'x' })).toEqual([])
  })

  it('treats an empty string as present', async () => {
    // Deliberately empty is a choice; unset is a mistake.
    expect(await missing(stdio({ env: { T: '${X}' } }), { X: '' })).toEqual([])
  })

  it('checks urls and headers too', async () => {
    const server: McpServer = {
      name: 'api', transport: 'http', url: 'https://${HOST}/mcp',
      headers: { Authorization: 'Bearer ${TOKEN}' }, enabled: true,
    }
    expect(await missing(server)).toEqual(['${HOST}', '${TOKEN}'])
  })
})

describe('preparing servers for a driver', () => {
  it('resolves a stdio server', async () => {
    const { servers } = await resolve([stdio({ args: ['--root', '${HOME}', '$HOME {x}'], env: { KEY: '${A}/${B}' } })], {
      HOME: '/Users/x', A: 's3', B: 'cret',
    })
    expect(servers).toEqual([{
      name: 'files', type: 'stdio', command: 'mcp-files',
      args: ['--root', '/Users/x', '$HOME {x}'], env: { KEY: 's3/cret' },
    }])
  })

  it('resolves an http server', async () => {
    const { servers } = await resolve([{
      name: 'api', transport: 'http', url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer ${TOKEN}' }, enabled: true,
    }], { TOKEN: 'abc' })
    expect(servers).toEqual([{
      name: 'api', type: 'http', url: 'https://example.test/mcp',
      headers: { Authorization: 'Bearer abc' },
    }])
  })

  it('drops a disabled server entirely, without reading its secrets', async () => {
    // Not passed along disabled: the point of the switch is that the agent
    // never sees the tools, and a provider that ignored the flag would offer
    // them anyway.
    expect(await resolve([stdio({ enabled: false, env: { T: '${NOPE}' } })])).toEqual({ servers: [], unavailable: [], resolvedSecrets: [] })
  })

  it('drops a server that is missing its command or url', async () => {
    // It cannot start, and handing it over turns a configuration mistake into a
    // provider error several layers from the cause.
    expect((await resolve([stdio({ command: undefined }), { name: 'api', transport: 'http', enabled: true }])).servers).toEqual([])
  })

  it('keeps the healthy ones when a neighbour is broken', async () => {
    // One bad entry must not cost the agent every other tool it has.
    const { servers, unavailable } = await resolve([
      stdio({ name: 'broken', command: undefined }), stdio({ name: 'locked', env: { KEY: '${NOPE}' } }), stdio({ name: 'good' }),
    ])
    expect(servers.map(server => server.name)).toEqual(['good'])
    expect(unavailable.map(server => server.name)).toEqual(['locked'])
  })
})

describe('what the guarantee covers', () => {
  it('keeps the reference out of the resolved config only at the edge', async () => {
    // The property: harness stores `${VAR}` and resolves it at spawn, so the
    // log holds the reference and the process holds the value.
    const stored = stdio({ env: { TOKEN: '${SECRET}' } })
    const { servers: resolved } = await resolve([stored], { SECRET: 's3cret' })

    // What gets written down.
    expect(JSON.stringify(stored)).toContain('${SECRET}')
    expect(JSON.stringify(stored)).not.toContain('s3cret')
    // What the agent's process gets.
    expect(JSON.stringify(resolved)).toContain('s3cret')
  })
})
