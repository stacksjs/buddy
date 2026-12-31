import type { SessionState } from '@harness/engine'
import { threadTitle } from './thread-search'
import { escapeTranscriptText, renderTranscriptMarkdown } from './transcript-markdown'

export function subagentTranscript(session: SessionState, turnId: number, taskId: string, observingBackground: boolean) {
  const origin = session.turns.find(turn => turn.id === turnId)
  const agents = origin?.subagents?.filter(agent => agent.taskId === taskId)
  if (agents?.length !== 1) return null
  const agent = agents[0]!
  const calls = new Set(agent.earlierParentCallIds)
  if (agent.parentCallId) calls.add(agent.parentCallId)
  const latestTurn = session.turns.at(-1)
  const childCanRun = agent.status === 'running' || agent.status === 'pending'
  const activity = session.turns.flatMap((turn) => {
    // A resumed or switched account can have the same native tool token.
    // Only the native conversation that owns this task contributes entries.
    if (turn.boundProviderSessionId !== agent.providerSessionId) return []
    const tools = turn.toolCalls.filter(call => call.parentCallId && calls.has(call.parentCallId)).map((call) => {
      const ownsBackground = observingBackground && turn.status === 'complete'
        && session.providerSessionId === agent.providerSessionId
      const running = childCanRun && call.parentCallId === agent.parentCallId
        && ((turn === latestTurn && turn.status === 'running') || ownsBackground)
      return {
        nameHtml: escapeTranscriptText(call.name),
        detailHtml: call.detail ? escapeTranscriptText(call.detail) : '',
        status: call.ok === true ? 'Completed' : call.ok === false ? 'Failed' : running ? 'Running' : 'Result unavailable',
      }
    })
    const replies = (turn.subagentReplies ?? []).filter(reply => calls.has(reply.parentCallId) && reply.text.trim())
      .map((reply, index) => ({ id: `${turn.id}-${index}`, text: reply.text.trimEnd() }))
    return tools.length || replies.length ? [{ turnId: turn.id, tools, replies }] : []
  })
  const status = {
    pending: 'Last reported pending', running: 'Last reported running',
    completed: 'Completed', failed: 'Failed', stopped: 'Stopped',
  }[agent.status]
  return {
    titleHtml: escapeTranscriptText(agent.title || 'Subagent'),
    summaryHtml: agent.summary ? escapeTranscriptText(agent.summary) : '',
    status,
    parentTitle: threadTitle(session),
    parentHref: `/s/${session.id}#turn-${turnId}`,
    activity,
  }
}

/** Keep provider Markdown out of the STX directive and interpolation passes. */
export function renderSubagentAnswers(html: string, view: NonNullable<ReturnType<typeof subagentTranscript>>): string {
  const replies = new Map(view.activity.flatMap(entry => entry.replies.map(reply => [reply.id, reply.text] as const)))
  return new HTMLRewriter().on('[data-subagent-answer]', {
    element(element) {
      const text = replies.get(element.getAttribute('data-subagent-answer') ?? '')
      if (text) element.setInnerContent(renderTranscriptMarkdown(text), { html: true })
    },
  }).transform(html)
}
