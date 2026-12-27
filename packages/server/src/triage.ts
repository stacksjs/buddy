/**
 * Interactive Triage Queue (adapted conceptually from T3 Code's TriageService.ts
 * and triagePrompt.ts).
 *
 * Classifies and prioritizes active threads needing human decisions so users
 * can rapidly approve, answer, retry, snooze, or archive them in order.
 */

import type { HarnessState, SessionState } from '@harness/engine'
import { threadDisplayTitle } from '@harness/contract'
import { threadShelf } from '@harness/engine'
import { threadOpenHref } from './thread-workflows'

export type TriageCategory = 'approval' | 'input' | 'failed' | 'running' | 'review-ready' | 'idle'

export interface TriageItem {
  sessionId: number
  workspaceId: number
  title: string
  driver: string
  model: string
  category: TriageCategory
  priority: number
  summary: string
  href: string
  tags: string[]
  lastSeq: number
}

export interface TriageQueueResult {
  items: TriageItem[]
  counts: Record<TriageCategory, number>
  /** The first thread waiting on a person. Running and finished threads are listed, not jumped to. */
  nextItem: TriageItem | null
}

const needsPerson: ReadonlySet<TriageCategory> = new Set(['approval', 'input', 'failed'])

function classifySession(session: SessionState): { category: TriageCategory, priority: number, summary: string } {
  const pendingCount = session.pendingApprovals?.length ?? 0
  if (session.state === 'awaiting-approval' || pendingCount > 0) {
    return {
      category: 'approval',
      priority: 100,
      summary: pendingCount > 1 ? `${pendingCount} tool approvals waiting` : 'Tool approval waiting',
    }
  }
  const inputCount = session.pendingInputs?.length ?? 0
  if (session.state === 'awaiting-input' || inputCount > 0) {
    return {
      category: 'input',
      priority: 90,
      summary: inputCount > 1 ? `${inputCount} agent questions waiting` : 'Agent question waiting for input',
    }
  }
  const lastTurn = session.turns.at(-1)
  if (session.state === 'failed' || lastTurn?.status === 'failed') {
    return {
      category: 'failed',
      priority: 80,
      summary: 'Last turn failed and needs inspection or retry',
    }
  }
  if (session.state === 'running') {
    return {
      category: 'running',
      priority: 50,
      summary: 'Turn currently running',
    }
  }
  if (session.turns.length > 0 && lastTurn?.status === 'complete') {
    return {
      category: 'review-ready',
      priority: 30,
      summary: `Completed ${session.turns.length} ${session.turns.length === 1 ? 'turn' : 'turns'}; ready for review`,
    }
  }
  return {
    category: 'idle',
    priority: 10,
    summary: 'Idle draft or thread',
  }
}

export function buildTriageQueue(
  state: HarnessState,
  profileId: number,
  options: {
    tagsBySession?: ReadonlyMap<number, string[]>
    includeIdle?: boolean
    excludeSessionId?: number
  } = {},
): TriageQueueResult {
  const counts: Record<TriageCategory, number> = {
    'approval': 0,
    'input': 0,
    'failed': 0,
    'running': 0,
    'review-ready': 0,
    'idle': 0,
  }

  const items: TriageItem[] = []
  for (const session of state.sessions.values()) {
    const workspace = state.workspaces.get(session.workspaceId)
    if (!workspace || workspace.profileId !== profileId) continue
    // Someone already put these away; triage is for what is still on the desk.
    if (['archived', 'snoozed', 'settled'].includes(threadShelf(session))) continue
    if (options.excludeSessionId && session.id === options.excludeSessionId) continue

    const { category, priority, summary } = classifySession(session)
    counts[category] += 1
    if (category === 'idle' && !options.includeIdle) continue

    items.push({
      sessionId: session.id,
      workspaceId: session.workspaceId,
      title: threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
      driver: session.driverKind,
      model: session.model,
      category,
      priority,
      summary,
      href: threadOpenHref(session, { openAtLastMessage: true }),
      tags: options.tagsBySession?.get(session.id) ?? [],
      lastSeq: session.lastSeq,
    })
  }

  items.sort((a, b) => (b.priority - a.priority) || (b.lastSeq - a.lastSeq))

  return {
    items,
    counts,
    nextItem: items.find(item => needsPerson.has(item.category)) ?? null,
  }
}

/** Build a concise triage briefing prompt summarizing pending threads for an assistant. */
export function buildTriagePrompt(items: TriageItem[], focus?: string): string {
  if (!items.length) {
    return 'There are currently no threads requiring triage in this profile.'
  }
  const lines = [
    focus?.trim() ? `Triage focus: ${focus.trim()}` : 'Triage summary for active workspace threads:',
    '',
  ]
  for (const item of items.slice(0, 20)) {
    const tagSuffix = item.tags.length ? ` [${item.tags.join(', ')}]` : ''
    lines.push(`- #${item.sessionId} (${item.category}) ${item.title}${tagSuffix}: ${item.summary}`)
  }
  lines.push('', 'Recommend the highest-leverage next action for each urgent thread.')
  return lines.join('\n')
}
