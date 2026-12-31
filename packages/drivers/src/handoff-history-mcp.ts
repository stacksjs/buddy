import type { HandoffHistoryQuery, ReadHandoffHistory } from './types'
import { randomBytes } from 'node:crypto'
import { handoffHistoryInput, handoffHistoryTool } from './handoff-history-tool'

export const handoffHistoryMcpName = 'harness-handoff-history'

export async function serveHandoffHistory(
  read: (args: HandoffHistoryQuery, signal: AbortSignal) => Promise<ReturnType<ReadHandoffHistory>>,
) {
  const [{ McpServer }, { WebStandardStreamableHTTPServerTransport }, inputSchema] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/mcp.js'),
    import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'),
    handoffHistoryInput(),
  ])
  const authorization = `Bearer ${randomBytes(32).toString('hex')}`
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 16_384,
    async fetch(request, listener) {
      if (request.headers.get('host') !== listener.url.host || request.headers.has('origin')
        || request.headers.get('authorization') !== authorization)
        return new Response(null, { status: 403 })
      if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 })
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })

      const mcp = new McpServer({ name: handoffHistoryMcpName, version: '1.0.0' })
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      mcp.registerTool(handoffHistoryTool.name, {
        title: handoffHistoryTool.label,
        description: handoffHistoryTool.description,
        inputSchema,
        annotations: { readOnlyHint: true },
      }, async (args, { signal }) => {
        const result = await read(args, AbortSignal.any([signal, request.signal]))
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: 'error' in result }
      })
      await mcp.connect(transport)
      try {
        return await transport.handleRequest(request)
      }
      finally {
        await mcp.close()
      }
    },
  })

  return {
    url: new URL('/mcp', server.url).href,
    authorization,
    close: () => server.stop(true),
  }
}

export type HandoffHistoryMcp = Awaited<ReturnType<typeof serveHandoffHistory>>
