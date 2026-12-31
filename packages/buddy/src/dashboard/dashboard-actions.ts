/**
 * Actions a maintainer requested by ticking checkboxes on the dependency
 * dashboard issue.
 */
export interface DashboardActions {
  /** Branches whose PRs should be rebased */
  rebaseBranches: string[]
  /** Whether every open buddy PR should be rebased */
  rebaseAll: boolean
  /** Whether a full scan-and-update run was requested */
  manualRun: boolean
}

/** A ticked checkbox: `- [x]` with optional leading horizontal whitespace. */
const CHECKED = String.raw`^[ \t]*-[ \t]*\[[xX]\][ \t]*`

const REBASE_BRANCH_LINE = new RegExp(`${CHECKED}<!--[ \\t]*rebase-branch=([^\\r\\n<>]*?)[ \\t]*-->`)
const REBASE_ALL_LINE = new RegExp(`${CHECKED}<!--[ \\t]*rebase-all-open-prs[ \\t]*-->`)
const MANUAL_JOB_LINE = new RegExp(`${CHECKED}<!--[ \\t]*manual job[ \\t]*-->`)
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/
const UNCHECK_LINE = /^([ \t]*-[ \t]*)\[[xX]\]([ \t]*<!--[ \t]*(?:rebase-branch=[^\r\n<>]*?|rebase-all-open-prs|manual job)[ \t]*-->)/

/**
 * Reads the checkboxes a maintainer ticked on the dashboard issue.
 *
 * Only ticked boxes are reported; the unticked markers the dashboard always
 * renders are ignored.
 *
 * @param body - Dashboard issue body
 * @returns The requested actions, all empty when nothing was ticked
 * @example
 * ```ts
 * const actions = parseDashboardActions(issue.body)
 * for (const branch of actions.rebaseBranches)
 *   await rebaseBranch(branch)
 * ```
 */
export function parseDashboardActions(body: string | null | undefined): DashboardActions {
  if (!body)
    return { rebaseBranches: [], rebaseAll: false, manualRun: false }

  const rebaseBranches: string[] = []
  let rebaseAll = false
  let manualRun = false
  let activeFence: { char: string, len: number } | null = null

  for (const line of body.split(/\r?\n/)) {
    const fence = FENCE_LINE.exec(line)
    if (fence) {
      const ch = fence[1][0]
      const len = fence[1].length
      if (!activeFence)
        activeFence = { char: ch, len }
      else if (activeFence.char === ch && len >= activeFence.len && /^[ \t]*$/.test(line.slice(fence[0].length)))
        activeFence = null
      continue
    }
    if (activeFence)
      continue

    const branchMatch = REBASE_BRANCH_LINE.exec(line)
    if (branchMatch) {
      const branch = branchMatch[1].trim()
      if (branch && !rebaseBranches.includes(branch))
        rebaseBranches.push(branch)
      continue
    }
    if (REBASE_ALL_LINE.test(line))
      rebaseAll = true
    if (MANUAL_JOB_LINE.test(line))
      manualRun = true
  }

  return {
    rebaseBranches,
    rebaseAll,
    manualRun,
  }
}

/**
 * Reports whether any action was requested.
 *
 * @param actions - Parsed dashboard actions
 */
export function hasDashboardActions(actions: DashboardActions): boolean {
  return actions.rebaseBranches.length > 0 || actions.rebaseAll || actions.manualRun
}

/**
 * Unticks every dashboard checkbox so a handled request is not replayed on the
 * next run.
 *
 * Only the boxes buddy owns are touched — a checkbox a maintainer added to
 * the issue by hand is left alone.
 *
 * @param body - Dashboard issue body
 * @returns The body with all buddy checkboxes cleared
 */
export function uncheckDashboardActions(body: string): string {
  let activeFence: { char: string, len: number } | null = null
  return body.split('\n').map((line) => {
    const fence = FENCE_LINE.exec(line)
    if (fence) {
      const ch = fence[1][0]
      const len = fence[1].length
      if (!activeFence)
        activeFence = { char: ch, len }
      else if (activeFence.char === ch && len >= activeFence.len && /^[ \t]*\r?$/.test(line.slice(fence[0].length)))
        activeFence = null
      return line
    }
    if (activeFence)
      return line
    return line.replace(UNCHECK_LINE, '$1[ ]$2')
  }).join('\n')
}
