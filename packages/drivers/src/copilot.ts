import type { Driver } from './types'
import { createAcpDriver } from './acp'

// Event names, routing rules and lost-session errors are ported from
// packages/provider-acp-registry/src/server/copilotAcp.ts in T3 Code at
// 54edf6af83e72fefa86c2977afdd762b9075101c (v0.1.18). See T3CODE-LICENSE.md.
const META_KEY = 'github.com/copilot'
const SESSION_EVENT = 'github.com/copilot/sessionEvent'

/** Copilot keeps failing every prompt with these until its process is replaced. */
const LOST_SESSION_MARKERS = [
  'session event delivery failed: session not found: ',
  'session lock unavailable during is_session_generation_current: acquisition timed out',
]

interface SessionEvent {
  sessionId?: unknown
  type?: unknown
  agentId?: unknown
  data?: Record<string, unknown>
}

interface Attribution {
  delta?: { kind: string, text: string, subagent: boolean }
  agents: Set<string>
}

/**
 * Copilot streams a subagent's reply into the parent session as ordinary
 * message chunks. Its opt-in event feed names the author of each chunk just
 * before the chunk arrives, so a chunk is dropped only when the event ahead of
 * it carries the same text and belongs to a subagent.
 */
function subagentTextFilter() {
  const sessions = new Map<string, Attribution>()

  function observe(event: SessionEvent | undefined): void {
    if (typeof event?.sessionId !== 'string') return
    const session = sessions.get(event.sessionId) ?? { agents: new Set<string>() }
    sessions.set(event.sessionId, session)
    const agentId = typeof event.agentId === 'string' ? event.agentId : undefined
    if (event.type === 'subagent.started' && agentId) session.agents.add(agentId)
    else if ((event.type === 'subagent.completed' || event.type === 'subagent.failed') && agentId) session.agents.delete(agentId)
    else if (event.type === 'assistant.message_delta' && typeof event.data?.deltaContent === 'string') {
      // Copilot 1.0.114 and later name only the agent, without the parent call.
      const subagent = typeof event.data.parentToolCallId === 'string' || (agentId !== undefined && session.agents.has(agentId))
      session.delta = { kind: event.type, text: event.data.deltaContent, subagent }
    }
  }

  return (params?: { sessionId?: string, update?: { sessionUpdate?: string } }, method?: string): boolean => {
    if (method === SESSION_EVENT) {
      observe(params as SessionEvent | undefined)
      return false
    }
    const update = params?.update as { sessionUpdate?: string, content?: { type?: string, text?: string } } | undefined
    const session = params?.sessionId ? sessions.get(params.sessionId) : undefined
    if (!session || update?.sessionUpdate !== 'agent_message_chunk') return false
    const { delta } = session
    session.delta = undefined
    return Boolean(delta?.subagent && update.content?.type === 'text' && update.content.text === delta.text)
  }
}

export const CopilotDriver: Driver = createAcpDriver({
  kind: 'copilot',
  binary: 'copilot',
  acpArgs: config => config.model && config.model !== 'default' ? ['--acp', '--model', config.model] : ['--acp'],
  // The CLI has no command that reports sign-in, and it can also borrow the
  // GitHub CLI's login. A refused session is the only reliable signal, so the
  // probe reports the install and the turn error carries the way to sign in.
  sessionBehavior: {
    oneTimeAutoApproval: true,
    clientCapabilitiesMeta: {
      [META_KEY]: { events: ['subagent.started', 'subagent.completed', 'subagent.failed', 'assistant.message_delta'] },
    },
    createUpdateFilter: subagentTextFilter,
    // Copilot refuses a session that hands it a stdio server. Those belong in
    // Copilot's own MCP configuration, which it loads by itself.
    acceptsMcpServer: server => server.type !== 'stdio',
    loginHint: 'Run `copilot login` to connect your account.',
    needsNewProcess: error => error.code === -32603
      // Older releases put the cause in data.details, newer ones in the message.
      && [error.message, error.data?.details].some(text => typeof text === 'string' && LOST_SESSION_MARKERS.some(marker => text.includes(marker))),
  },
})
