import type { ProviderEvent } from '../src/types'
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexDriver } from '../src/codex'

/** Answers as codex-cli 0.141.0 did when it was asked about a local MCP server. */
const fixture = `#!${process.execPath}
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const page = (text) => ({ contents: [{ uri: 'ui://tides/app.html', mimeType: 'text/html;profile=mcp-app', text, _meta: { ui: { csp: { connectDomains: ['https://tides.example.com', 'http://127.0.0.1:4789'] }, prefersBorder: true } } }] })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  appendFileSync('requests.log', JSON.stringify({ method, params }) + '\\n')
  const send = frame => console.log(JSON.stringify(frame))
  const respond = payload => send({ id, ...payload })
  if (method === 'initialize') respond({ result: {} })
  else if (method === 'thread/start') respond({ result: { thread: { id: 'native' } } })
  else if (method === 'turn/start') {
    respond({ result: { turn: { id: 'turn' } } })
    const done = (itemId, more) => {
      const item = { type: 'mcpToolCall', id: itemId, server: 'tides', tool: 'show_tides', arguments: { port: 'Den Helder' }, status: 'completed', error: null, result: { content: [{ type: 'text', text: 'High at 9' }], structuredContent: { high: 9 }, _meta: null }, ...more }
      send({ method: 'item/started', params: { threadId: 'native', turnId: 'turn', item: { ...item, result: null } } })
      send({ method: 'item/completed', params: { threadId: 'native', turnId: 'turn', item } })
    }
    done('shown', { mcpAppResourceUri: 'ui://tides/app.html' })
    done('plain', {})
    done('broken', { mcpAppResourceUri: 'ui://tides/app.html', result: null, error: { message: 'no' } })
    done('elsewhere', { mcpAppResourceUri: 'https://example.com/app.html' })
    done('missing', { mcpAppResourceUri: 'ui://tides/missing.html' })
    send({ method: 'turn/completed', params: { threadId: 'native', turn: { id: 'turn', status: 'completed' } } })
  }
  else if (method === 'mcpServer/resource/read') setTimeout(() => respond(params.uri.includes('missing') ? { error: { message: 'gone' } } : { result: page('<p>Tides</p>') }), 60)
  else if (method === 'mcpServerStatus/list') respond({ result: params.cursor
    ? { data: [{ name: 'tides', tools: { save: { name: 'save', annotations: { title: 'Save tide' } }, look: { name: 'look', annotations: { readOnlyHint: true } }, secret: { name: 'secret', _meta: { ui: { visibility: ['model'] } } } } }], nextCursor: null }
    : { data: [{ name: 'other', tools: { save: { name: 'save' } } }], nextCursor: 'next' } })
  else if (method === 'mcpServer/tool/call') respond({ result: { content: [{ type: 'text', text: 'Saved' }, { type: 'image' }], structuredContent: null, isError: null, _meta: null } })
  else respond({ error: { message: 'unexpected ' + method } })
}
`

test('a finished tool call brings the page its server supplied, before the turn ends', async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), 'harness-codex-apps-'))
  const binaryPath = join(workspacePath, 'codex-fixture')
  writeFileSync(binaryPath, fixture, { mode: 0o755 })
  const instance = await CodexDriver.create({ binaryPath, workspacePath, autoApprove: true })
  try {
    await expect(instance.mcpApps!.read('tides', 'ui://tides/app.html')).rejects.toThrow('not running')
    const events: ProviderEvent[] = []
    for await (const event of instance.startTurn({ text: 'Show the tides' })) events.push(event)
    expect(events.filter(event => event.type === 'tool-app')).toEqual([{ type: 'tool-app', callId: 'shown', app: {
      server: 'tides', tool: 'show_tides', html: '<p>Tides</p>', sites: { connect: ['https://tides.example.com'] }, border: true,
      input: { port: 'Den Helder' }, result: { content: [{ type: 'text', text: 'High at 9' }], structuredContent: { high: 9 } },
    } }])
    expect(events.at(-1)?.type).toBe('turn-complete')
    expect(events.filter(event => event.type === 'turn-complete')).toHaveLength(1)
    expect(events.filter(event => event.type === 'tool-call-end')).toHaveLength(5)

    const apps = instance.mcpApps!
    expect(await apps.tool('tides', 'save')).toEqual({ name: 'save', title: 'Save tide', callable: true, readOnly: false })
    expect(await apps.tool('tides', 'look')).toMatchObject({ callable: true, readOnly: true })
    expect(await apps.tool('tides', 'secret')).toMatchObject({ callable: false })
    expect(await apps.tool('tides', 'nothing')).toBeNull()
    expect(await apps.tool('unknown', 'save')).toBeNull()
    expect(await apps.call('tides', 'save', { at: 9 })).toEqual({ content: [{ type: 'text', text: 'Saved' }] })
    expect(await apps.read('tides', 'ui://tides/app.html')).toHaveLength(1)
    await expect(apps.read('tides', 'ui://tides/missing.html')).rejects.toThrow('did not answer')
    const requests = readFileSync(join(workspacePath, 'requests.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(requests[0].params.capabilities.extensions).toEqual({ 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } })
    expect(requests.find(request => request.method === 'mcpServer/tool/call').params).toEqual({ threadId: 'native', server: 'tides', tool: 'save', arguments: { at: 9 } })
  }
  finally {
    await instance.stop()
    rmSync(workspacePath, { recursive: true, force: true })
  }
})
