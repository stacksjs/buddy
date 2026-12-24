import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { redact } from '../../src/ai/redact'
import { applySuggestion } from '../../src/review/apply'
import type { ProposedFix } from '../../src/review/preview'
import { fixEdit, reviewGit } from './review-fixes'
import { command, desktopEnvironment } from './workspace'

export interface FixCheck {
  status: 'running' | 'passed' | 'failed'
  files: string[]
  output: string
}

export interface FixCommit {
  sha: string
  message: string
  /** Local branch that keeps the commit once its worktree is gone */
  branch?: string
}

function cleanOutput(output: string): string {
  return redact(stripVTControlCharacters(output)).trim().slice(-24_000)
}

/** Resolve a saved worktree, which has to be one Buddy created. */
function fixWorktree(worktree: string, root: string): string {
  if (!existsSync(worktree) || !existsSync(root)) throw new Error('Buddy could not find the saved fix worktree.')
  const path = realpathSync(worktree)
  if (dirname(path) !== realpathSync(root) || !lstatSync(join(path, '.git'), { throwIfNoEntry: false })?.isFile())
    throw new Error('The saved fix folder is not a Buddy worktree.')
  return path
}

/** Verify that the worktree has exactly the approved, unstaged replacement. */
export async function requireAppliedFix(worktree: string, root: string, head: string, fix: ProposedFix): Promise<string> {
  const path = fixWorktree(worktree, root)

  const [location, branch, status, before, summary] = await Promise.all([
    reviewGit(path, ['rev-parse', '--show-toplevel', 'HEAD']),
    reviewGit(path, ['symbolic-ref', '-q', 'HEAD']),
    reviewGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
    reviewGit(path, ['cat-file', 'blob', `${head}:${fix.path}`]),
    reviewGit(path, ['diff', '--no-ext-diff', '--summary', 'HEAD']),
  ])
  if (location.code !== 0 || location.output.trimEnd() !== `${path}\n${head}` || branch.code !== 1)
    throw new Error('The fix worktree is no longer detached at the reviewed commit.')
  if (status.code !== 0 || status.output !== ` M ${fix.path}\0` || before.code !== 0 || summary.code !== 0 || summary.output)
    throw new Error('The worktree must contain only the reviewed, unstaged patch.')

  const edit = fixEdit(before.output, fix)
  if (!edit) throw new Error('The saved patch no longer matches the reviewed commit.')
  const expected = applySuggestion(before.output, fix.line, fix.replacement, fix.line + edit.removed.length - 1)
  const file = join(path, fix.path)
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile() || realpathSync(file) !== file || readFileSync(file, 'utf8') !== expected)
    throw new Error('The file has changed since the fix was applied.')
  return path
}

const testSuffix = /\.(?:test|spec)\.[cm]?[jt]sx?$/

function relatedTests(files: string[], changed: string): string[] {
  if (testSuffix.test(changed)) return [changed]
  let scope = posix.dirname(changed)
  while (scope !== '.' && !files.includes(`${scope}/package.json`)) scope = posix.dirname(scope)
  const tests = files.filter(file => (scope === '.' || file.startsWith(`${scope}/`)) && testSuffix.test(file))
  const stem = posix.basename(changed, posix.extname(changed))
  const matching = tests.filter(file => posix.basename(file).replace(testSuffix, '') === stem)
  return matching.length || scope === '.' ? matching : tests
}

/** Run tracked Bun tests from the applied worktree, using the checkout's installed dependencies if needed. */
export async function testAppliedFix(worktree: string, root: string, checkout: string, head: string, fix: ProposedFix, onTests: (files: string[]) => void): Promise<FixCheck> {
  const path = await requireAppliedFix(worktree, root, head, fix)
  const listing = await reviewGit(path, ['ls-files', '-z'])
  if (listing.code !== 0) throw new Error('Git could not list the tests in the worktree.')
  const files = relatedTests(listing.output.split('\0').filter(Boolean), fix.path)
  if (!files.length) throw new Error('Buddy could not find a related Bun test file in this checkout.')
  onTests(files)

  const bun = Bun.which('bun', { PATH: desktopEnvironment.PATH })
  if (!bun) throw new Error('Buddy could not find Bun. Install Bun before running the tests.')
  const configDir = mkdtempSync(join(tmpdir(), 'buddy-fix-tests-'))
  const config = join(configDir, 'bunfig.toml')
  const modules = join(path, 'node_modules')
  const installed = join(checkout, 'node_modules')
  let linked = false
  try {
    // Run the selected unit tests without the application's app-wide preload.
    writeFileSync(config, '', { mode: 0o600 })
    if (!existsSync(modules) && existsSync(installed)) {
      symlinkSync(realpathSync(installed), modules, 'dir')
      linked = true
    }
    const env = { PATH: desktopEnvironment.PATH, HOME: configDir, TMPDIR: configDir, APP_ENV: 'test', NODE_ENV: 'test', NO_COLOR: '1' }
    const result = await command([bun, '--no-env-file', `--config=${config}`, 'test', ...files.map(file => `./${file}`)], { cwd: path, env, timeout: 5 * 60_000 })
    const output = cleanOutput(`${result.output}\n${result.error}`)
    if (result.code !== 0) return { status: 'failed', files, output: output || `Bun exited with status ${result.code}.` }
    if (!/^\s*[1-9]\d* pass\s*$/m.test(output)) return { status: 'failed', files, output: `Bun did not report any passing tests.\n${output}` }
    // Remove our temporary node_modules symlink before verifying worktree
    // cleanliness, so repositories without `node_modules` in `.gitignore` pass.
    if (linked && lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) {
      unlinkSync(modules)
      linked = false
    }
    await requireAppliedFix(path, root, head, fix)
    return { status: 'passed', files, output }
  }
  finally {
    if (linked && lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules)
    rmSync(configDir, { recursive: true, force: true })
  }
}

/** Commit the approved patch locally using the checkout's configured Git identity. */
export async function commitAppliedFix(worktree: string, root: string, head: string, fix: ProposedFix, message: string): Promise<FixCommit> {
  const path = await requireAppliedFix(worktree, root, head, fix)
  const result = await reviewGit(path, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--', fix.path])
  if (result.code !== 0) throw new Error(cleanOutput(result.error || result.output) || 'Git could not commit the fix.')
  const commit = await reviewGit(path, ['rev-parse', 'HEAD'])
  if (commit.code !== 0) throw new Error('Git committed the patch, but Buddy could not read the new commit ID.')
  const sha = commit.output.trim()
  return { sha, message, branch: await keepOnBranch(path, sha) }
}

/** Point a branch at a commit, which nothing else would once the worktree is gone. */
async function keepOnBranch(path: string, sha: string): Promise<string> {
  const branch = `review-fix/${sha.slice(0, 12)}`
  const result = await reviewGit(path, ['branch', '--force', '--no-track', branch, sha])
  if (result.code !== 0) throw new Error(`Git committed ${sha.slice(0, 12)}, but could not create a branch for it. ${cleanOutput(result.error)}`)
  return branch
}

/**
 * Remove a fix worktree that holds nothing but what Buddy put there.
 *
 * @param fix - The fix the worktree was created for
 * @param commit - Its commit, when it was committed
 * @returns Branch that keeps the commit, when there is one
 * @throws When the worktree has other changes or commits
 */
export async function removeFixWorktree(worktree: string, root: string, head: string, fix: ProposedFix, commit?: FixCommit): Promise<string | undefined> {
  const path = fixWorktree(worktree, root)
  let branch: string | undefined
  if (commit) {
    const [current, status] = await Promise.all([
      reviewGit(path, ['rev-parse', 'HEAD']),
      reviewGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
    ])
    if (current.code !== 0 || current.output.trim() !== commit.sha || status.code !== 0 || status.output)
      throw new Error('The worktree has changes made after the fix was committed. Remove it yourself once you no longer need them.')
    branch = await keepOnBranch(path, commit.sha)
  }
  else {
    await requireAppliedFix(path, root, head, fix)
  }

  const repository = await reviewGit(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (repository.code !== 0) throw new Error('Buddy could not find the repository of the worktree.')
  const removed = await reviewGit(root, ['--git-dir', repository.output.trimEnd(), 'worktree', 'remove', '--force', '--', path])
  if (removed.code !== 0) throw new Error(`Git could not remove the worktree. ${cleanOutput(removed.error)}`)
  return branch
}
