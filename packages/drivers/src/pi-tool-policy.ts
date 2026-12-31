import type { PiRecord } from './pi-rpc'
import type { HandoffHistoryMcp } from './handoff-history-mcp'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handoffHistoryTool } from './handoff-history-tool'

const STATUS_KEY = 'harness-tool-policy'
export const piHistoryToolName = `mcp__harness_handoff_history__${handoffHistoryTool.name}`

const historyRegistration = (path: string, history: HandoffHistoryMcp) => `
  const name = ${JSON.stringify(piHistoryToolName)}
  function ownsHistoryTool() {
    return pi.getAllTools().some(tool => tool.name === name && tool.sourceInfo?.path === ${JSON.stringify(path)})
  }
  pi.registerTool({
    name,
    label: ${JSON.stringify(handoffHistoryTool.label)},
    description: ${JSON.stringify(handoffHistoryTool.description)},
    parameters: Type.Object({
      itemId: Type.Optional(Type.String({ maxLength: 80 })),
      textOffset: Type.Optional(Type.Integer({ minimum: 0 })),
      beforePosition: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
    async execute(_id, args, signal) {
      const unavailable = 'Saved history is unavailable for this turn.'
      let result
      try {
        const timeout = AbortSignal.timeout(300_000)
        const response = await fetch(${JSON.stringify(history.url)}, {
          method: 'POST',
          headers: {
            Authorization: ${JSON.stringify(history.authorization)},
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
          },
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: ${JSON.stringify(handoffHistoryTool.name)}, arguments: args },
          }),
        })
        if (response.ok) ({ result } = await response.json())
      }
      catch {}
      if (!Array.isArray(result?.content)) throw new Error(unavailable)
      if (result.isError === true) throw new Error(result.content[0]?.text ?? unavailable)
      return { content: result.content, details: {} }
    },
  })
`

// The blocking tool_call hook and confirmation flow are adapted from
// packages/provider-pi/src/server/mcpExtensionSource.ts in T3 Code at
// 431da7f4e55b82b386e68a9f32c543fac2efedf5. See T3CODE-LICENSE.md.
const extensionSource = (stamp: string, fullAccess: boolean, path: string, history?: HandoffHistoryMcp) => `
import { createHash } from 'node:crypto'
${history ? "import { Type } from 'typebox'" : ''}

const READ_ONLY = new Set(['read', 'grep', 'find', 'ls', 'tool_search'])

function summarize(input: unknown) {
  const json = JSON.stringify(input, null, 2) ?? ''
  if (json.length <= 4000) return json
  const hash = createHash('sha256').update(json, 'utf16le').digest('hex')
  return json.slice(0, 4000) + '\\n[Input truncated. SHA-256: ' + hash + ']'
}

export default function harnessPolicy(pi) {
  ${history ? historyRegistration(path, history) : ''}
  pi.on('session_start', (_event, ctx) => {
    ${history ? 'if (!ownsHistoryTool()) return' : ''}
    ctx.ui.setStatus(${JSON.stringify(STATUS_KEY)}, ${JSON.stringify(stamp)})
  })
  pi.on('tool_call', async (event, ctx) => {
    if (${fullAccess}) return
    ${history ? 'if (event.toolName === name && ownsHistoryTool()) return' : ''}
    const builtin = pi.getAllTools().find(tool => tool.name === event.toolName)?.sourceInfo?.source === 'builtin'
    if (builtin && READ_ONLY.has(event.toolName)) return
    const approved = await ctx.ui.confirm(
      ${JSON.stringify(stamp + ':')} + event.toolName,
      summarize(event.input),
      { signal: ctx.signal },
    )
    if (!approved) return { block: true, reason: 'Tool call declined in Buddy.' }
  })
}
`

export async function createPiToolPolicy(fullAccess = false, history?: HandoffHistoryMcp) {
  const stamp = randomUUID()
  const dir = await mkdtemp(join(tmpdir(), 'harness-pi-policy-'))
  const path = join(dir, 'policy.ts')
  const dispose = () => {
    history?.close()
    return rm(dir, { recursive: true, force: true })
  }
  try {
    await writeFile(path, extensionSource(stamp, fullAccess, path, history), { mode: 0o600, flag: 'wx' })
  }
  catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  return {
    path,
    ...(history ? { history } : {}),
    ready: (event: PiRecord) => event.type === 'extension_ui_request' && event.method === 'setStatus'
      && event.statusKey === STATUS_KEY && event.statusText === stamp,
    approval(event: PiRecord) {
      if (event.type !== 'extension_ui_request' || event.method !== 'confirm' || typeof event.id !== 'string'
        || typeof event.title !== 'string' || !event.title.startsWith(stamp + ':')) return undefined
      const toolName = event.title.slice(stamp.length + 1)
      if (!toolName) return undefined
      const detail = typeof event.message === 'string' ? event.message : ''
      return { requestId: event.id, toolName, args: { input: detail }, ...(detail ? { detail } : {}) }
    },
    dispose,
  }
}
