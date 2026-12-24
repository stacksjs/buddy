import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'
import { desktopResource } from '@stacksjs/desktop-build'
import { actions, type ActionId } from '../../resources/native/actions'
import type { ItemKind, ItemState } from '../../resources/native/model'
import { redact } from '../../src/ai/redact'
import type { ReviewFixPreview } from '../../src/review/preview'
import { commitAppliedFix, removeFixWorktree, testAppliedFix, type FixCheck, type FixCommit } from './fix-verification'
import { applyReviewFix, availableFixes, recoverReviewFixes } from './review-fixes'
import { command, createWorkspace, desktopEnvironment, loadBuddyProjects, registerBuddyProject, unregisterBuddyProject } from './workspace'

const workspace = createWorkspace()
interface Run {
  id: string
  action: ActionId
  project: string
  projectId?: string
  repository: string
  number?: number
  startedAt: string
  status: 'running' | 'complete' | 'failed'
  output: string
  fixPreview?: ReviewFixPreview
  appliedFixes?: Record<number, string>
  fixChecks?: Record<number, FixCheck>
  fixCommits?: Record<number, FixCommit>
}

const dataDir = process.env.STACKS_DESKTOP_DATA_DIR || join(homedir(), '.buddy', 'desktop')
const historyFile = join(dataDir, 'runs.json')
const runs: Run[] = []
const activeFixes = new Set<string>()
const worktreeRoot = join(dataDir, 'worktrees')
try {
  if (historyFile) {
    const saved = JSON.parse(readFileSync(historyFile, 'utf8')) as Run[]
    if (Array.isArray(saved)) {
      runs.push(...saved.filter(run => run && Object.hasOwn(actions, run.action)).slice(0, 50).map(run => run.status === 'running'
        ? { ...run, status: 'failed' as const, output: 'Buddy closed before the command reported a result. Check the checkout or GitHub for its current state.' }
        : {
            ...run,
            output: typeof run.output === 'string' ? stripVTControlCharacters(run.output) : '',
            ...(run.fixChecks ? { fixChecks: Object.fromEntries(Object.entries(run.fixChecks).map(([index, check]) => [index, check.status === 'running'
              ? { ...check, status: 'failed' as const, output: 'Buddy closed before the tests finished. Run them again.' }
              : check])) } : {}),
            fixPreview: run.action === 'preview-pr-fixes' && run.status === 'complete'
              ? availableFixes(run.fixPreview) ?? recoverReviewFixes(typeof run.output === 'string' ? stripVTControlCharacters(run.output) : '', run.number)
              : undefined,
          }))
    }
  }
}
catch {}

function saveRuns() {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const staged = `${historyFile}.tmp`
    writeFileSync(staged, JSON.stringify(runs), { mode: 0o600 })
    renameSync(staged, historyFile)
  }
  catch {}
}

function argsFor(action: ActionId, number: string): string[] {
  switch (action) {
    case 'analyze-pr': return ['review', number, '--light', '--dry-run']
    case 'review-pr': return ['review', number, '--dry-run']
    case 'preview-pr-fixes': return ['review', number, '--preview-fixes']
    case 'post-review': return ['review', number]
    case 'diagnose-ci': return ['fix-ci', '--pr', number, '--dry-run']
    case 'repair-ci': return ['fix-ci', '--pr', number]
    case 'check-gates': return ['gate', number, '--dry-run']
    case 'publish-gates': return ['gate', number]
    case 'preview-touch': return ['touch', number, '--dry-run']
    case 'run-touch': return ['touch', number]
    case 'rebase-pr': return ['rebase', number]
    case 'preview-issue': return ['handle-issue', '--issue', number, '--dry-run']
    case 'triage-issue': return ['handle-issue', '--issue', number]
    case 'review-local': return ['review']
    case 'fix-local': return ['review', '--fix', '--yes']
    case 'scan': return ['scan']
    case 'preview-update': return ['update', '--dry-run']
    case 'update': return ['update']
    case 'dashboard': return ['dashboard']
    case 'report': return ['report']
    case 'vuln-audit': return ['audit', '--format', 'pretty', '--fail-on', 'none']
    case 'audit': return ['security', '--format', 'pretty', '--no-color']
    case 'branches': return ['list-branches']
    case 'cleanup': return ['cleanup', '--dry-run']
    case 'doctor': return ['doctor']
  }
}

function respond(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
}

async function checkoutFor(run: Run) {
  const projects = await workspace.ensureCheckouts()
  const checkouts = projects.filter(project => project.repository === run.repository && (run.projectId ? project.id === run.projectId : project.name === run.project))
  if (checkouts.length !== 1) throw new Error('Buddy could not find the local checkout used for this preview.')
  return checkouts[0]
}

/** Remove the worktrees of a run that leaves the history, except those somebody worked in. */
async function removeWorktreesOf(run: Run): Promise<void> {
  for (const [index, worktree] of Object.entries(run.appliedFixes ?? {})) {
    const fix = run.fixPreview?.fixes[Number(index)]
    if (!run.fixPreview || !fix || !existsSync(worktree)) continue
    try { await removeFixWorktree(worktree, worktreeRoot, run.fixPreview.headSha, fix, run.fixCommits?.[Number(index)]) }
    catch (failure) { console.warn(`Kept ${worktree}: ${redact(failure instanceof Error ? failure.message : String(failure))}`) }
  }
}

async function startRun(request: Request) {
  const body = await request.json().catch(() => null) as { action?: string, project?: string, repository?: string, number?: number, kind?: string, confirmed?: boolean } | null
  if (!body || typeof body.action !== 'string' || !Object.hasOwn(actions, body.action)) return respond({ message: 'Select a Buddy action.' }, 400)
  const action = body.action as ActionId
  const spec = actions[action]
  let checkout = typeof body.project === 'string' ? workspace.checkout(body.project) : undefined
  if (!checkout && typeof body.project === 'string') {
    const projects = await workspace.ensureCheckouts()
    checkout = projects.find(project => project.id === body.project)
  }
  if (!checkout || (body.repository && checkout.repository !== body.repository)) return respond({ message: 'Select a matching local checkout.' }, 400)
  if (spec.requires !== 'project' && (body.kind !== spec.requires || !Number.isSafeInteger(body.number) || !body.number || body.number < 1))
    return respond({ message: 'Select an issue or pull request for this action.' }, 400)
  if (spec.writes && body.confirmed !== true) return respond({ message: 'Confirm the action before running it.' }, 409)
  if (runs.some(run => run.status === 'running' && run.repository === checkout.repository))
    return respond({ message: 'Buddy is already working on this repository.' }, 409)

  const executable = desktopResource('buddy-cli')
  if (!executable) return respond({ message: 'The Buddy command helper is missing. Rebuild the app.' }, 500)

  const run: Run = {
    id: crypto.randomUUID(), action, project: checkout.name, projectId: checkout.id, repository: checkout.repository,
    ...(body.number ? { number: body.number } : {}),
    startedAt: new Date().toISOString(), status: 'running', output: '',
  }
  runs.unshift(run)
  if (runs.length > 50) {
    const index = runs.findLastIndex(item => item.status !== 'running' && !Array.from(activeFixes).some(key => key.startsWith(`${item.id}/`)))
    if (index >= 0) void removeWorktreesOf(runs.splice(index, 1)[0])
  }
  saveRuns()
  const token = workspace.token()
  void (async () => {
    let previewDir: string | undefined
    try {
      if (action === 'preview-pr-fixes') previewDir = mkdtempSync(join(tmpdir(), 'buddy-review-'))
      const previewFile = previewDir ? join(previewDir, 'preview.json') : undefined
      const result = await command([executable, ...argsFor(action, String(body.number ?? ''))], {
        cwd: checkout.path, timeout: 15 * 60_000,
        env: {
          ...desktopEnvironment,
          GITHUB_REPOSITORY: checkout.repository,
          ...(action === 'review-pr' || action === 'preview-pr-fixes' || action === 'post-review' ? { BUDDY_DESKTOP_CODEX: '1' } : {}),
          BUDDY_DESKTOP_REVIEW_PREVIEW_FILE: previewFile,
          ...(token && !process.env.GITHUB_TOKEN ? { GITHUB_TOKEN: token } : {}),
        },
      })
      run.output = redact(stripVTControlCharacters([result.output, result.error].filter(Boolean).join('\n'))).slice(-70_000).trim()
      run.status = result.code === 0 ? 'complete' : 'failed'
      if (previewFile && run.status === 'complete') {
        try { run.fixPreview = availableFixes(JSON.parse(readFileSync(previewFile, 'utf8'))) }
        catch {}
      }
      if (!run.output) run.output = result.code === 0 ? 'Completed.' : `Buddy returned exit code ${result.code}.`
    }
    catch (failure) {
      run.status = 'failed'
      run.output = redact(failure instanceof Error ? failure.message : String(failure))
    }
    finally {
      if (previewDir) try { rmSync(previewDir, { recursive: true, force: true }) } catch {}
      saveRuns()
    }
  })()
  return respond(run, 202)
}

async function manageFix(request: Request, action: 'apply' | 'test' | 'commit' | 'remove') {
  const body = await request.json().catch(() => null) as { runId?: string, fixIndex?: number, confirmed?: boolean, message?: string } | null
  if (!body || typeof body.runId !== 'string' || typeof body.fixIndex !== 'number' || !Number.isSafeInteger(body.fixIndex) || body.fixIndex < 0)
    return respond({ message: 'Select a saved fix in Runs.' }, 400)
  if (body.confirmed !== true) return respond({ message: 'Review the diff and confirm the fix first.' }, 409)
  const { fixIndex } = body
  const run = runs.find(item => item.id === body.runId && item.action === 'preview-pr-fixes' && item.status === 'complete')
  const preview = run?.fixPreview
  const fix = preview?.fixes[fixIndex]
  if (!run?.number || !preview || !fix) return respond({ message: 'This fix is no longer available. Run the preview again.' }, 404)
  if (!dataDir) return respond({ message: 'The Buddy data folder is unavailable.' }, 500)
  const root = worktreeRoot
  let worktree = run.appliedFixes?.[fixIndex]
  if (worktree && !existsSync(worktree)) {
    delete run.appliedFixes?.[fixIndex]
    delete run.fixChecks?.[fixIndex]
    worktree = undefined
    saveRuns()
  }
  if (action === 'apply' && worktree) return respond({ path: worktree })
  if (action !== 'apply' && !worktree) return respond({ message: 'Apply the fix in a worktree first.' }, 409)
  if (worktree && run.fixCommits?.[fixIndex] && action !== 'remove') {
    if (action === 'test')
      return respond({ message: 'This fix has already been committed.' }, 409)
    return respond(run.fixCommits[fixIndex])
  }
  const message = typeof body.message === 'string' ? body.message.trim() : ''
  if (action === 'commit') {
    if (run.fixChecks?.[fixIndex]?.status !== 'passed') return respond({ message: 'Run the tests successfully before committing.' }, 409)
    if (!message || message.length > 200 || /[\x00-\x1F\x7F]/.test(message)) return respond({ message: 'Enter a one-line commit message of at most 200 characters.' }, 400)
  }

  const key = `${run.id}/${fixIndex}`
  if (activeFixes.has(key)) return respond({ message: 'Buddy is already working on this fix.' }, 409)
  activeFixes.add(key)
  if (action === 'test' && worktree) {
    const check: FixCheck = { status: 'running', files: [], output: '' }
    run.fixChecks = { ...run.fixChecks, [fixIndex]: check }
    saveRuns()
    void (async () => {
      try {
        const checkout = await checkoutFor(run)
        const result = await testAppliedFix(worktree, root, checkout.path, preview.headSha, fix, (files) => {
          check.files = files
          saveRuns()
        })
        Object.assign(check, result)
      }
      catch (failure) {
        check.status = 'failed'
        check.output = redact(failure instanceof Error ? failure.message : String(failure))
      }
      finally { activeFixes.delete(key); saveRuns() }
    })()
    return respond(check, 202)
  }
  try {
    if (action === 'remove' && worktree) {
      const commit = run.fixCommits?.[fixIndex]
      const branch = await removeFixWorktree(worktree, root, preview.headSha, fix, commit)
      if (commit && branch) commit.branch = branch
      delete run.appliedFixes?.[fixIndex]
      delete run.fixChecks?.[fixIndex]
      saveRuns()
      return respond({ removed: true, ...(branch ? { branch } : {}) })
    }
    if (action === 'commit' && worktree) {
      const commit = await commitAppliedFix(worktree, root, preview.headSha, fix, message)
      run.fixCommits = { ...run.fixCommits, [fixIndex]: commit }
      saveRuns()
      return respond(commit)
    }
    const checkout = await checkoutFor(run)
    const path = await applyReviewFix(checkout, run.number, preview.headSha, fix, root)
    run.appliedFixes = { ...run.appliedFixes, [fixIndex]: path }
    // A new worktree starts from the reviewed commit; an earlier commit stays on its branch.
    delete run.fixCommits?.[fixIndex]
    saveRuns()
    return respond({ path })
  }
  finally { activeFixes.delete(key) }
}

export default async function handleNativeRequest(request: Request): Promise<Response> {
  const url = new URL(request.url)
  try {
    if (request.method === 'GET' && url.pathname === '/api/workspace') {
      const status = url.searchParams.get('state')
      const state: ItemState = status === 'closed' || status === 'all' ? status : 'open'
      return respond(await workspace.feed(state, url.searchParams.get('refresh') === '1'))
    }
    if (request.method === 'GET' && url.pathname === '/api/item') {
      const repository = url.searchParams.get('repo') ?? ''
      const number = Number(url.searchParams.get('number'))
      const kind = url.searchParams.get('kind')
      if (!Number.isSafeInteger(number) || number < 1 || (kind !== 'issue' && kind !== 'pull')) return respond({ message: 'Invalid issue or pull request.' }, 400)
      const detail = await workspace.detail(repository, number, kind as ItemKind)
      return detail ? respond(detail) : respond({ message: 'This repository has no registered local checkout.' }, 404)
    }
    if (url.pathname === '/api/projects') {
      if (request.method === 'GET') return respond(loadBuddyProjects())
      if (request.method === 'POST') {
        const body = await request.json().catch(() => null) as { path?: unknown } | null
        const target = typeof body?.path === 'string' ? body.path.trim() : ''
        let isDir = false
        if (target && isAbsolute(target)) {
          try { isDir = statSync(target).isDirectory() }
          catch { isDir = false }
        }
        if (!isDir)
          return respond({ message: 'Select an existing absolute local repository directory.' }, 400)
        const registered = registerBuddyProject(target)
        workspace.invalidate()
        return respond(registered, 201)
      }
      if (request.method === 'DELETE') {
        const id = url.searchParams.get('id') ?? ''
        if (!id) return respond({ message: 'Missing project id.' }, 400)
        const removed = unregisterBuddyProject(id)
        if (removed)
          workspace.invalidate()
        return respond({ removed })
      }
      return respond({ message: 'Method unavailable.' }, 405)
    }
    if (url.pathname === '/api/runs') {
      if (request.method === 'GET') return respond(runs)
      if (request.method === 'POST') return await startRun(request)
      return respond({ message: 'Method unavailable.' }, 405)
    }
    if (request.method === 'POST') {
      if (url.pathname === '/api/runs/apply-fix') return await manageFix(request, 'apply')
      if (url.pathname === '/api/runs/test-fix') return await manageFix(request, 'test')
      if (url.pathname === '/api/runs/commit-fix') return await manageFix(request, 'commit')
      if (url.pathname === '/api/runs/remove-fix') return await manageFix(request, 'remove')
    }
    return respond({ message: 'Not found.' }, 404)
  }
  catch (failure) {
    return respond({ message: redact(failure instanceof Error ? failure.message : String(failure)) }, 502)
  }
}
