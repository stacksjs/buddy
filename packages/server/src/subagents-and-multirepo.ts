/**
 * Subagents panel projection (T3 Code v0.1.18 #49751) and multi-repository
 * project status aggregator (T3 Code v0.1.18 #35925).
 */

import type { SessionState } from '@harness/engine'

export type SubagentSummaryStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped'

export interface SubagentPanelItem {
  turnId: number
  taskId: string
  label: string
  status: SubagentSummaryStatus
  href: string
  replyPreview: string
}

export interface SubagentsPanelSummary {
  sessionId: number
  total: number
  activeCount: number
  counts: Record<SubagentSummaryStatus, number>
  items: SubagentPanelItem[]
}

/**
 * Project every subagent / delegated task recorded on a session into a compact
 * panel summary with status counts and deep-link paths.
 */
export function summarizeSessionSubagents(session: SessionState): SubagentsPanelSummary {
  const counts: Record<SubagentSummaryStatus, number> = {
    pending: 0,
    running: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
  }
  const items: SubagentPanelItem[] = []

  for (const turn of session.turns) {
    const replies = turn.subagentReplies ?? []
    const nativeSubagents = turn.subagents ?? []

    if (nativeSubagents.length > 0) {
      for (const agent of nativeSubagents) {
        const status: SubagentSummaryStatus = agent.status in counts ? agent.status : 'pending'
        counts[status] += 1
        const reply = agent.parentCallId
          ? replies.find(r => r.parentCallId === agent.parentCallId)?.text ?? ''
          : ''
        items.push({
          turnId: turn.id,
          taskId: agent.taskId,
          label: (agent.title?.trim() || agent.summary?.trim() || agent.taskId).slice(0, 100),
          status,
          href: `/s/${session.id}/subagents/${turn.id}/${encodeURIComponent(agent.taskId)}`,
          replyPreview: (reply || agent.summary || '').replace(/\s+/gu, ' ').trim().slice(0, 180),
        })
      }
      continue
    }

    for (const call of turn.toolCalls ?? []) {
      const lower = call.name.toLowerCase()
      if (!lower.includes('agent') && !lower.includes('subagent') && !lower.includes('delegate') && lower !== 'task') {
        continue
      }
      const status: SubagentSummaryStatus = call.ok === null
        ? 'running'
        : call.ok === false
          ? 'failed'
          : 'completed'
      counts[status] += 1

      items.push({
        turnId: turn.id,
        taskId: call.callId,
        label: call.name.slice(0, 100),
        status,
        href: `/s/${session.id}/subagents/${turn.id}/${encodeURIComponent(call.callId)}`,
        replyPreview: '',
      })
    }
  }

  return {
    sessionId: session.id,
    total: items.length,
    activeCount: counts.pending + counts.running,
    counts,
    items,
  }
}

export interface ProjectRepoStatusInput {
  name: string
  path: string
  branch: string
  dirtyFiles: number
  ahead: number
  behind: number
  hasConflicts?: boolean
}

export interface MultiRepoProjectSummary {
  repositoryCount: number
  overallStatus: 'clean' | 'dirty' | 'diverged' | 'conflict'
  totalDirtyFiles: number
  totalAhead: number
  totalBehind: number
  branchesAligned: boolean
  uniqueBranches: string[]
  repositories: Array<ProjectRepoStatusInput & { status: 'clean' | 'dirty' | 'diverged' | 'conflict' }>
}

/**
 * Aggregate git health across multiple repositories belonging to a single
 * workspace project (#35925).
 */
export function aggregateProjectRepositories(repos: readonly ProjectRepoStatusInput[]): MultiRepoProjectSummary {
  const uniqueBranches = [...new Set(repos.map(r => r.branch.trim()).filter(Boolean))]
  let totalDirtyFiles = 0
  let totalAhead = 0
  let totalBehind = 0
  let hasConflict = false
  let hasDirty = false
  let hasDiverged = false

  const repositories = repos.map((repo) => {
    const dirty = Math.max(0, Math.floor(repo.dirtyFiles))
    const ahead = Math.max(0, Math.floor(repo.ahead))
    const behind = Math.max(0, Math.floor(repo.behind))
    totalDirtyFiles += dirty
    totalAhead += ahead
    totalBehind += behind

    let status: 'clean' | 'dirty' | 'diverged' | 'conflict' = 'clean'
    if (repo.hasConflicts) {
      status = 'conflict'
      hasConflict = true
    }
    else if (dirty > 0) {
      status = 'dirty'
      hasDirty = true
    }
    else if (ahead > 0 || behind > 0) {
      status = 'diverged'
      hasDiverged = true
    }

    return { ...repo, dirtyFiles: dirty, ahead, behind, status }
  })

  const overallStatus = hasConflict
    ? 'conflict'
    : hasDirty
      ? 'dirty'
      : hasDiverged
        ? 'diverged'
        : 'clean'

  return {
    repositoryCount: repositories.length,
    overallStatus,
    totalDirtyFiles,
    totalAhead,
    totalBehind,
    branchesAligned: uniqueBranches.length <= 1,
    uniqueBranches,
    repositories,
  }
}
