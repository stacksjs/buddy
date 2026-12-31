import type { ReviewFixPreview } from '../review/preview'
import type { ActionId } from './actions'
import type { FixCheck, FixCommit } from './fix-worktrees'
import type { Checkout } from './fixes'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { redact } from '../ai/redact'
import { actionArguments, actions } from './actions'
import { command, commandEnvironment } from './command'
import { commitAppliedFix, removeFixWorktree, testAppliedFix } from './fix-worktrees'
import { applyReviewFix, availableFixes, recoverReviewFixes } from './fixes'
import { loadSaved, writeSaved } from './storage'

export { actionArguments, actions } from './actions'
export type { ActionId } from './actions'
export { redact } from '../ai/redact'
export { command, commandEnvironment } from './command'
export { commitAppliedFix, removeFixWorktree, testAppliedFix } from './fix-worktrees'
export type { FixCheck, FixCommit } from './fix-worktrees'
export { applyReviewFix, availableFixes, recoverReviewFixes } from './fixes'
export type { Checkout } from './fixes'
export { reviewReport, testResultLabel } from './report'
export type { ReviewReport } from './report'
export { loadSaved, writeSaved } from './storage'
export type { SavedList } from './storage'
export { visibleItems, workKey } from './model'
export type { ItemKind, ItemState, WorkItem } from './model'
export { addCheckout, createWorkspace, loadBuddyProjects, registerBuddyProject, repositoryOf, unregisterBuddyProject } from './workspace'
export type { BuddyProjectEntry, Feed, ProjectSource, Workspace } from './workspace'
export type { ProposedFix, ReviewFixPreview } from '../review/preview'

/** One action somebody ran, with what came of it. */
export interface Run {
  id: string
  action: ActionId
  project: string
  projectId?: string
  repository: string
  number?: number
  startedAt: string
  status: 'running' | 'complete' | 'failed' | 'cancelled'
  output: string
  fixPreview?: ReviewFixPreview
  /** Worktree of each applied fix, by its place in the preview */
  appliedFixes?: Record<number, string>
  fixChecks?: Record<number, FixCheck>
  fixCommits?: Record<number, FixCommit>
}

export interface RunRequest {
  action?: unknown
  number?: unknown
  /** What `number` is the number of */
  kind?: unknown
  /** Somebody agreed to an action that writes */
  confirmed?: unknown
}

export interface FixRequest {
  runId?: unknown
  fixIndex?: unknown
  confirmed?: unknown
  message?: unknown
}

export type FixAction = 'apply' | 'test' | 'commit' | 'remove'

export type FixAnswer
  = | { path: string }
    | FixCheck
    | FixCommit
    | { removed: true, branch?: string }

/** A request that cannot be met, with the HTTP status that says why. */
export class RunError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'RunError'
  }
}

export interface RunsOptions {
  /** Where the history and the fix worktrees are kept */
  dataDir: string
  /**
   * Folders where an earlier Buddy kept its history. They are read once, while
   * `dataDir` has no history, and left as they are. Fixes applied there stay usable.
   */
  earlier?: string[]
  /** The command that starts Buddy's CLI, such as `['buddy']` */
  cli: () => string[] | undefined
  /** The checkouts there are now, to find the one a saved run used */
  checkouts: () => Promise<Checkout[]>
  /** GitHub token for commands that are not signed in otherwise */
  token?: () => string | undefined
  /** Environment of the commands */
  env?: Record<string, string | undefined>
}

export interface Runs {
  list: () => { runs: Run[], problem?: string }
  /** Start an action in a checkout. The answer comes at once; the run goes on. */
  start: (request: RunRequest, checkout: Checkout) => Run
  /** Stop a run. What it already did stays done. */
  cancel: (runId: unknown) => void
  /** Apply, test, commit or remove one proposed fix. */
  fix: (action: FixAction, request: FixRequest) => Promise<FixAnswer>
  /** Stop everything that is running. */
  close: () => void
}

/** How many runs the history keeps. */
const HISTORY = 50

const RUN_TIMEOUT_MS = 15 * 60_000

const message = (failure: unknown): string => redact(failure instanceof Error ? failure.message : String(failure))

/** Bring back a saved run. One that was under way when Buddy closed did not finish. */
function restore(run: Run): Run {
  if (run.status === 'running')
    return { ...run, status: 'failed', output: 'Buddy closed before the command reported a result. Check the checkout or GitHub for its current state.' }
  const output = typeof run.output === 'string' ? stripVTControlCharacters(run.output) : ''
  return {
    ...run,
    output,
    ...(run.fixChecks
      ? {
          fixChecks: Object.fromEntries(Object.entries(run.fixChecks).map(([index, check]) => [index, check.status === 'running'
            ? { ...check, status: 'failed' as const, output: 'Buddy closed before the tests finished. Run them again.' }
            : check])),
        }
      : {}),
    fixPreview: run.action === 'preview-pr-fixes' && run.status === 'complete'
      ? availableFixes(run.fixPreview) ?? recoverReviewFixes(output, run.number)
      : undefined,
  }
}

function readRuns(file: string): Run[] {
  const entries: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(entries)) throw new TypeError('It is not a list.')
  return entries as Run[]
}

/**
 * Run Buddy's actions for a window, and keep what came of them.
 *
 * One action runs in a repository at a time. The history survives a restart.
 */
export function createRuns(options: RunsOptions): Runs {
  const historyFile = join(options.dataDir, 'runs.json')
  const worktreeRoot = join(options.dataDir, 'worktrees')
  const earlier = (options.earlier ?? []).filter(directory => directory !== options.dataDir)
  /** The folder a fix worktree is in, which an earlier Buddy may have made. */
  const rootOf = (worktree: string): string => earlier.map(directory => join(directory, 'worktrees'))
    .find(root => worktree.startsWith(root + sep)) ?? worktreeRoot
  /** Fixes somebody is applying, testing, committing or removing. */
  const activeFixes = new Set<string>()
  /** How to stop each command that is running, by run. */
  const running = new Map<string, AbortController>()
  /** What to say about the history itself, such as that it could not be read or saved. */
  let problem: string | undefined

  const first = !existsSync(historyFile)
  const saved = loadSaved(historyFile)
  if (saved.keptAt)
    problem = `Buddy could not read its earlier runs. The file was kept as ${saved.keptAt}.`
  const entries = saved.entries as Run[]
  if (first && !saved.keptAt) {
    for (const directory of earlier) {
      const file = join(directory, 'runs.json')
      // Read, not loaded: an earlier history that is damaged is not this one's to move.
      try { entries.push(...readRuns(file)) }
      catch (failure) { if (existsSync(file)) problem = `Buddy could not read the runs in ${file}: ${message(failure)}` }
    }
    entries.sort((a, b) => String(b?.startedAt ?? '').localeCompare(String(a?.startedAt ?? '')))
  }
  const runs = entries.filter(run => run && Object.hasOwn(actions, run.action)).slice(0, HISTORY).map(restore)

  function save(): void {
    try { writeSaved(historyFile, runs) }
    catch (failure) { problem = `Buddy could not save its runs: ${message(failure)}` }
  }

  if (first && runs.length) save()

  async function checkoutFor(run: Run): Promise<Checkout> {
    const found = (await options.checkouts()).filter(checkout => checkout.repository === run.repository
      && (run.projectId ? checkout.id === run.projectId : checkout.name === run.project))
    if (found.length !== 1) throw new Error('Buddy could not find the local checkout used for this preview.')
    return found[0]
  }

  /** Remove the worktrees of a run that leaves the history, except those somebody worked in. */
  async function removeWorktreesOf(run: Run): Promise<void> {
    for (const [index, worktree] of Object.entries(run.appliedFixes ?? {})) {
      const fix = run.fixPreview?.fixes[Number(index)]
      if (!run.fixPreview || !fix || !existsSync(worktree)) continue
      try { await removeFixWorktree(worktree, rootOf(worktree), run.fixPreview.headSha, fix, run.fixCommits?.[Number(index)]) }
      catch (failure) { console.warn(`Kept ${worktree}: ${message(failure)}`) }
    }
  }

  async function execute(run: Run, cli: string[], checkout: Checkout, stopping: AbortController): Promise<void> {
    let previewDir: string | undefined
    try {
      if (run.action === 'preview-pr-fixes') previewDir = mkdtempSync(join(tmpdir(), 'buddy-review-'))
      const previewFile = previewDir ? join(previewDir, 'preview.json') : undefined
      const token = options.token?.()
      const environment = options.env ?? commandEnvironment()
      const result = await command([...cli, ...actionArguments(run.action, String(run.number ?? ''))], {
        cwd: checkout.path,
        timeout: RUN_TIMEOUT_MS,
        signal: stopping.signal,
        env: {
          ...environment,
          GITHUB_REPOSITORY: checkout.repository,
          ...(['review-pr', 'preview-pr-fixes', 'post-review'].includes(run.action) ? { BUDDY_DESKTOP_CODEX: '1' } : {}),
          BUDDY_DESKTOP_REVIEW_PREVIEW_FILE: previewFile,
          ...(token && !environment.GITHUB_TOKEN ? { GITHUB_TOKEN: token } : {}),
        },
      })
      run.output = redact(stripVTControlCharacters([result.output, result.error].filter(Boolean).join('\n'))).slice(-70_000).trim()
      run.status = stopping.signal.aborted ? 'cancelled' : result.code === 0 ? 'complete' : 'failed'
      if (previewFile && run.status === 'complete') {
        try { run.fixPreview = availableFixes(JSON.parse(readFileSync(previewFile, 'utf8'))) }
        catch {}
      }
      if (!run.output) run.output = result.code === 0 ? 'Completed.' : `Buddy returned exit code ${result.code}.`
    }
    catch (failure) {
      run.status = 'failed'
      run.output = message(failure)
    }
    finally {
      running.delete(run.id)
      if (previewDir) try { rmSync(previewDir, { recursive: true, force: true }) } catch {}
      save()
    }
  }

  function start(request: RunRequest, checkout: Checkout): Run {
    if (typeof request.action !== 'string' || !Object.hasOwn(actions, request.action)) throw new RunError('Select a Buddy action.', 400)
    const action = request.action as ActionId
    const spec = actions[action]
    const number = spec.requires === 'project' ? undefined : request.number
    if (spec.requires !== 'project' && (request.kind !== spec.requires || !Number.isSafeInteger(number) || Number(number) < 1))
      throw new RunError('Select an issue or pull request for this action.', 400)
    if (spec.writes && request.confirmed !== true) throw new RunError('Confirm the action before running it.', 409)
    if (runs.some(run => run.status === 'running' && run.repository === checkout.repository))
      throw new RunError('Buddy is already working on this repository.', 409)
    const cli = options.cli()
    if (!cli?.length) throw new RunError('The Buddy command is missing. Install the app again.', 500)

    const run: Run = {
      id: crypto.randomUUID(), action, project: checkout.name, projectId: checkout.id, repository: checkout.repository,
      ...(number === undefined ? {} : { number: Number(number) }),
      startedAt: new Date().toISOString(), status: 'running', output: '',
    }
    runs.unshift(run)
    if (runs.length > HISTORY) {
      const index = runs.findLastIndex(item => item.status !== 'running' && !Array.from(activeFixes).some(key => key.startsWith(`${item.id}/`)))
      if (index >= 0) void removeWorktreesOf(runs.splice(index, 1)[0])
    }
    save()
    const stopping = new AbortController()
    running.set(run.id, stopping)
    void execute(run, cli, checkout, stopping)
    return run
  }

  async function test(run: Run, preview: ReviewFixPreview, fixIndex: number, worktree: string, check: FixCheck): Promise<void> {
    try {
      const checkout = await checkoutFor(run)
      Object.assign(check, await testAppliedFix(worktree, rootOf(worktree), checkout.path, preview.headSha, preview.fixes[fixIndex], (files) => {
        check.files = files
        save()
      }))
    }
    catch (failure) {
      check.status = 'failed'
      check.output = message(failure)
    }
    finally {
      activeFixes.delete(`${run.id}/${fixIndex}`)
      save()
    }
  }

  async function fix(action: FixAction, request: FixRequest): Promise<FixAnswer> {
    const { fixIndex } = request
    if (typeof request.runId !== 'string' || typeof fixIndex !== 'number' || !Number.isSafeInteger(fixIndex) || fixIndex < 0)
      throw new RunError('Select a saved fix in Runs.', 400)
    if (request.confirmed !== true) throw new RunError('Review the diff and confirm the fix first.', 409)
    const run = runs.find(item => item.id === request.runId && item.action === 'preview-pr-fixes' && item.status === 'complete')
    const preview = run?.fixPreview
    const proposed = preview?.fixes[fixIndex]
    if (!run?.number || !preview || !proposed) throw new RunError('This fix is no longer available. Run the preview again.', 404)

    let worktree = run.appliedFixes?.[fixIndex]
    if (worktree && !existsSync(worktree)) {
      delete run.appliedFixes?.[fixIndex]
      delete run.fixChecks?.[fixIndex]
      worktree = undefined
      save()
    }
    if (action === 'apply' && worktree) return { path: worktree }
    if (action !== 'apply' && !worktree) throw new RunError('Apply the fix in a worktree first.', 409)
    const committed = worktree ? run.fixCommits?.[fixIndex] : undefined
    if (committed && action === 'test') throw new RunError('This fix has already been committed.', 409)
    if (committed && action === 'commit') return committed

    const commitMessage = typeof request.message === 'string' ? request.message.trim() : ''
    if (action === 'commit') {
      if (run.fixChecks?.[fixIndex]?.status !== 'passed') throw new RunError('Run the tests successfully before committing.', 409)
      // eslint-disable-next-line no-control-regex
      if (!commitMessage || commitMessage.length > 200 || /[\x00-\x1F\x7F]/.test(commitMessage)) throw new RunError('Enter a one-line commit message of at most 200 characters.', 400)
    }

    const key = `${run.id}/${fixIndex}`
    if (activeFixes.has(key)) throw new RunError('Buddy is already working on this fix.', 409)
    activeFixes.add(key)
    if (action === 'test' && worktree) {
      const check: FixCheck = { status: 'running', files: [], output: '' }
      run.fixChecks = { ...run.fixChecks, [fixIndex]: check }
      save()
      void test(run, preview, fixIndex, worktree, check)
      return check
    }
    try {
      if (action === 'remove' && worktree) {
        const branch = await removeFixWorktree(worktree, rootOf(worktree), preview.headSha, proposed, committed)
        if (committed && branch) committed.branch = branch
        delete run.appliedFixes?.[fixIndex]
        delete run.fixChecks?.[fixIndex]
        save()
        return { removed: true, ...(branch ? { branch } : {}) }
      }
      if (action === 'commit' && worktree) {
        const commit = await commitAppliedFix(worktree, rootOf(worktree), preview.headSha, proposed, commitMessage)
        run.fixCommits = { ...run.fixCommits, [fixIndex]: commit }
        save()
        return commit
      }
      const path = await applyReviewFix(await checkoutFor(run), run.number, preview.headSha, proposed, worktreeRoot)
      run.appliedFixes = { ...run.appliedFixes, [fixIndex]: path }
      // A new worktree starts from the reviewed commit; an earlier commit stays on its branch.
      delete run.fixCommits?.[fixIndex]
      save()
      return { path }
    }
    finally { activeFixes.delete(key) }
  }

  return {
    list: () => ({ runs, ...(problem ? { problem } : {}) }),
    start,
    cancel(runId) {
      const stopping = typeof runId === 'string' ? running.get(runId) : undefined
      if (!stopping) throw new RunError('This run has already finished.', 409)
      stopping.abort()
    },
    fix,
    close: () => running.forEach(stopping => stopping.abort()),
  }
}
