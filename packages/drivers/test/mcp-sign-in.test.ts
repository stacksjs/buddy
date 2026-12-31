import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { ProviderEvent } from '../src/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeInstance } from '../src/claude'
import { CodexDriver } from '../src/codex'
import { authorizationPage, McpSignInError, oauthCallbackUrl, pastedUrl } from '../src/mcp-sign-in'

const folders: string[] = []
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })

describe('sign-in addresses', () => {
  const redirect = 'http://127.0.0.1:4000/callback'
  it('takes only the address this sign-in ends on', () => {
    expect(oauthCallbackUrl(' 127.0.0.1:4000/callback?code=a&state=s ', redirect, 's').href).toBe('http://127.0.0.1:4000/callback?code=a&state=s')
    expect(oauthCallbackUrl(`${redirect}?error=access_denied&state=s`, redirect, 's').searchParams.get('error')).toBe('access_denied')
    for (const wrong of ['', 'nope', `${redirect}?code=a&state=other`, `${redirect}?code=a`, `${redirect}?state=s`, `${redirect}?code=a&code=b&state=s`,
      `${redirect}?code=a&error=b&state=s`, 'http://127.0.0.1:4001/callback?code=a&state=s', 'http://127.0.0.1:4000/other?code=a&state=s',
      'http://user@127.0.0.1:4000/callback?code=a&state=s', 'http://169.254.169.254/callback?code=a&state=s'])
      expect(() => oauthCallbackUrl(wrong, redirect, 's')).toThrow()
    expect(() => pastedUrl('x'.repeat(20_000))).toThrow()
  })

  it('opens web pages only', () => {
    expect(authorizationPage('https://example.com/authorize', 'Codex', 'docs')).toBe('https://example.com/authorize')
    for (const wrong of ['javascript:alert(1)', 'file:///etc/passwd', undefined]) expect(() => authorizationPage(wrong, 'Codex', 'docs')).toThrow(McpSignInError)
  })
})

/** A Codex stand-in that listens for the callback the way the real one does. */
function fakeCodex(): string {
  const folder = mkdtempSync(join(tmpdir(), 'harness-codex-mcp-'))
  folders.push(folder)
  const path = join(folder, 'codex')
  writeFileSync(path, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('codex-cli 0.141.0'); process.exit(0) }
const say = frame => process.stdout.write(JSON.stringify(frame) + '\\n')
let text = ''
for await (const chunk of Bun.stdin.stream()) {
  text += Buffer.from(chunk).toString()
  for (let end; (end = text.indexOf('\\n')) >= 0; text = text.slice(end + 1)) {
    const { id, method, params } = JSON.parse(text.slice(0, end))
    if (method === 'initialize') say({ id, result: {} })
    else if (method === 'thread/start') {
      say({ method: 'mcpServer/startupStatus/updated', params: { threadId: 't', name: 'docs', status: 'failed', error: 'The docs MCP server is not logged in. Run codex mcp login docs.' } })
      say({ method: 'mcpServer/startupStatus/updated', params: { threadId: 't', name: 'broken', status: 'failed', error: 'spawn ENOENT' } })
      say({ id, result: { thread: { id: 't' } } })
    }
    else if (method === 'turn/start') {
      say({ id, result: { turn: { id: 'u' } } })
      say({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } })
    }
    else if (method === 'mcpServer/oauth/login') {
      if (params.name !== 'docs') { say({ id, error: { message: 'secret detail' } }); continue }
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
        say({ method: 'mcpServer/oauthLogin/completed', params: { name: 'docs', success: new URL(request.url).searchParams.get('code') === 'good' } })
        return new Response('Done')
      } })
      const redirect = encodeURIComponent('http://127.0.0.1:' + server.port + '/callback')
      say({ id, result: { authorizationUrl: 'https://example.com/authorize?state=s1&redirect_uri=' + redirect } })
    }
    else if (id !== undefined) say({ id, result: {} })
  }
}
process.exit(0)
`)
  chmodSync(path, 0o755)
  return path
}

describe('Codex', () => {
  const start = () => CodexDriver.signInToMcpServer!({ workspacePath: tmpdir(), binaryPath: fakeCodex() }, 'docs')
  const callback = (address: string | null) => new URL(new URL(address!).searchParams.get('redirect_uri')!)

  it('names the servers that need a sign-in each turn, and not the broken ones', async () => {
    const instance = await CodexDriver.create({ workspacePath: tmpdir(), binaryPath: fakeCodex() })
    try {
      for (let turn = 0; turn < 2; turn++) {
        const events: ProviderEvent[] = []
        for await (const event of instance.startTurn({ text: 'hi' })) events.push(event)
        expect(events.filter(event => event.type === 'mcp-sign-in')).toEqual([{ type: 'mcp-sign-in', server: 'docs' }])
        expect(events.at(-1)?.type).toBe('turn-complete')
      }
    }
    finally { await instance.stop() }
  })

  it('finishes with the pasted address, and refuses another one', async () => {
    const signIn = await start()
    try {
      expect(await signIn.signedIn()).toBe(false)
      await expect(signIn.complete('http://127.0.0.1:1/callback?code=good&state=s1')).rejects.toThrow('not from this sign-in')
      await signIn.complete(`${callback(signIn.authorizationUrl)}?code=good&state=s1`)
      expect(await signIn.signedIn()).toBe(true)
    }
    finally { await signIn.close() }
  })

  it('notices a browser on this machine, and a refusal', async () => {
    const here = await start()
    try {
      await fetch(`${callback(here.authorizationUrl)}?code=good&state=s1`)
      for (let wait = 0; wait < 50 && !await here.signedIn(); wait++) await Bun.sleep(20)
      expect(await here.signedIn()).toBe(true)
      await here.complete('')
    }
    finally { await here.close() }
    const refused = await start()
    try { await expect(refused.complete(`${callback(refused.authorizationUrl)}?code=bad&state=s1`)).rejects.toThrow('did not accept') }
    finally { await refused.close() }
  })

  it('does not repeat what the agent said when it cannot start', async () => {
    await expect(CodexDriver.signInToMcpServer!({ workspacePath: tmpdir(), binaryPath: fakeCodex() }, 'other')).rejects.toThrow('Codex could not start the sign-in to other.')
  })
})

describe('Claude Code', () => {
  type Status = { name: string, status: string, scope?: string }
  const result = { type: 'result', subtype: 'success', total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 }, uuid: '00000000-0000-0000-0000-000000000004', session_id: 's' }

  it('asks for the statuses only when a server is waiting', async () => {
    let asked = 0
    const turn = async (servers: Status[]) => {
      const instance = new ClaudeInstance({ workspacePath: tmpdir() }, () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'system', subtype: 'init', session_id: 's', mcp_servers: servers }
          yield result
        },
        async mcpServerStatus() { asked++; return [{ name: 'docs', status: 'needs-auth', scope: 'user' }, { name: 'Mail', status: 'needs-auth', scope: 'claudeai' }, { name: 'ok', status: 'connected' }] },
        close() {},
      }) as unknown as Query)
      const events: ProviderEvent[] = []
      for await (const event of instance.startTurn({ text: 'hi' })) events.push(event)
      return events.filter(event => event.type === 'mcp-sign-in')
    }
    expect(await turn([{ name: 'ok', status: 'connected' }, { name: 'claude.ai Mail', status: 'needs-auth' }])).toEqual([])
    expect(asked).toBe(0)
    expect(await turn([{ name: 'docs', status: 'pending' }])).toEqual([{ type: 'mcp-sign-in', server: 'docs' }])
  })

  it('hands over the pasted address, reconnects, and checks', async () => {
    const calls: unknown[] = []
    let status = 'needs-auth'
    const instance = new ClaudeInstance({ workspacePath: tmpdir() }, () => ({
      async mcpAuthenticate(server: string) { calls.push(['start', server]); return { authUrl: 'https://example.com/authorize', requiresUserAction: true } },
      async mcpSubmitOAuthCallbackUrl(server: string, address: string) {
        calls.push(['address', server, address])
        if (address.includes('bad')) throw new Error('state mismatch')
      },
      async reconnectMcpServer(server: string) { calls.push(['reconnect', server]); status = 'connected' },
      async mcpServerStatus() { return [{ name: 'docs', status }] },
      close() { calls.push(['close']) },
    }) as unknown as Query)
    const signIn = await instance.signInToMcpServer('docs')
    expect(signIn.authorizationUrl).toBe('https://example.com/authorize')
    await expect(signIn.complete('localhost:1/callback?code=bad')).rejects.toThrow('did not accept that address')
    expect(await signIn.signedIn()).toBe(false)
    await signIn.complete('localhost:1/callback?code=a')
    expect(await signIn.signedIn()).toBe(true)
    await signIn.close()
    expect(calls).toEqual([['start', 'docs'], ['address', 'docs', 'http://localhost:1/callback?code=bad'], ['address', 'docs', 'http://localhost:1/callback?code=a'], ['reconnect', 'docs'], ['close']])
  })
})
