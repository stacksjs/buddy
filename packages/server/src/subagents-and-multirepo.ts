/**
 * Multi-repository project status aggregator (T3 Code v0.1.18 #35925).
 */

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
