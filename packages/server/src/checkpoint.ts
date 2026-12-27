/**
 * Workspace snapshots, so a turn can be undone.
 *
 * An agent that edits eleven files and gets the ninth wrong is the normal case,
 * not the exceptional one. Reading a diff tells you it happened; a checkpoint is
 * what lets you take it back without hand-reverting eleven files.
 *
 * ## How the snapshot is taken
 *
 * A **temporary index**, not the stash and not a commit on your branch:
 *
 *     cp <live index> <temp>                    (read-tree HEAD when it cannot be reused)
 *     GIT_INDEX_FILE=<temp> git add -A
 *     GIT_INDEX_FILE=<temp> git write-tree      -> tree
 *     git commit-tree <tree> -p HEAD            -> commit
 *
 * Nothing about the user's own state moves. Their index is untouched, their
 * branch does not advance, the stash list does not grow, and no file in the
 * working tree changes. The result is a commit under `refs/harness/checkpoints`,
 * where `git gc` leaves it until the retention limit passes.
 *
 * `git add -A` respects `.gitignore`, so `node_modules` and build output stay
 * out. That is also the one thing a checkpoint cannot promise to restore — see
 * `restore`.
 *
 * ## Why not `git stash`
 *
 * `git stash` mutates: it reverts the working tree as a side effect of saving,
 * and it pushes onto a list the user also uses by hand. A harness that quietly
 * consumed someone's stash stack would be worse than one with no checkpoints.
 */

import { spawn } from 'node:child_process'
import { copyFile, lstat, mkdtemp, open, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { workspaceGitEnvironment } from './git-environment'

export const MAX_CHECKPOINT_FILE_BYTES = 10 * 1024 * 1024

export interface CaptureResult {
  /** The commit holding the snapshot, or null when nothing could be captured. */
  ref: string | null
  tree?: string
  /** Oversized changing files the checkpoint left out to keep turns fast (#50132). Undo keeps them as they are. */
  leftOut?: string[]
  /** Why capture did not happen, for a caller that must explain itself. */
  reason?: 'not-a-repository' | 'no-commits' | 'git-failed'
}

export interface RestoreResult {
  ok: boolean
  /** Files written back to the state the checkpoint recorded. */
  restored: number
  /** Files that did not exist at the checkpoint and were removed. */
  removed: number
  /** Files the checkpoint could not hold, left exactly as they are now. */
  leftOut?: string[]
  reason?: string
  cleanup?: () => Promise<void>
}

function git(cwd: string, args: string[], env?: Record<string, string>, input?: string | Uint8Array): Promise<{ ok: boolean, out: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('git', args, {
        cwd,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
        env: workspaceGitEnvironment(env),
      })
    }
    catch {
      return resolve({ ok: false, out: '' })
    }

    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
    let out = ''
    // A capture runs on the turn path, so it must not be able to hang a turn.
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      child.kill('SIGKILL')
      child.stdout?.destroy()
    }, 15000)
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { out += chunk })
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, out: '' }) })
    child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0 && !expired, out }) })
  })
}

export async function withTemporaryIndex<T>(run: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'harness-index-'))
  try {
    return await run({ GIT_INDEX_FILE: join(dir, 'index') })
  }
  finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Fill a temporary index with the state `git add -A` should start from.
 *
 * A copy of the live index carries the size and time Git last saw for every
 * file, so only changed files are read again. `read-tree` carries none, which
 * makes Git hash the whole repository. Two cases still need it: a caller that
 * names its own base, and an index with entries Git was told not to compare
 * with the disk (sparse checkouts, `--assume-unchanged`).
 */
async function seedIndex(workspacePath: string, env: { GIT_INDEX_FILE: string }, base?: string | null): Promise<boolean> {
  if (base === undefined) {
    const [live, flags] = await Promise.all([
      git(workspacePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index']),
      git(workspacePath, ['ls-files', '-v', '-z', '--', ':/']),
    ])
    if (live.ok && flags.ok && !/(?:^|\0)[a-zS] /u.test(flags.out)) {
      const path = live.out.trimEnd()
      try {
        const { mtimeMs } = await stat(path)
        await copyFile(path, env.GIT_INDEX_FILE)
        // Git re-reads a file changed in the same instant its index was written.
        // A newer time on the copy would hide that edit, so round it down.
        const seconds = Math.floor(mtimeMs / 1000)
        await utimes(env.GIT_INDEX_FILE, seconds, seconds)
        return true
      }
      catch (error) {
        // A repository can have commits and no index yet.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  return (await git(workspacePath, ['read-tree', base === undefined ? 'HEAD' : base ?? '--empty'], env)).ok
}

/**
 * A tree object for the working tree exactly as it stands.
 *
 * Shared with the diff, which needs the *same* notion of "now" the checkpoint
 * uses. Comparing a checkpoint tree against the live index instead reports a
 * file that is present but untracked as deleted: it is in the tree and not in
 * the index, and git has no way to know you still have it.
 *
 * Built in a temporary index, so nothing the user owns moves.
 */
export async function snapshotTree(workspacePath: string, excluded: string[] = [], base?: string | null): Promise<string | null> {
  return withTemporaryIndex(async (env) => {
    if (!(await seedIndex(workspacePath, env, base))) return null
    const paths = excluded.length ? ['--', '.', ...excluded.map(path => `:(exclude,literal)${path}`)] : []
    if (!(await git(workspacePath, ['add', '-A', ...paths], env)).ok) return null
    const tree = await git(workspacePath, ['write-tree'], env)
    return tree.ok ? tree.out.trim() : null
  })
}

/**
 * Find modified or untracked files exceeding `maxBytes` so checkpoints stop
 * re-saving large changing files (databases, logs, media) on every turn (#50132).
 */
export async function findOversizedCheckpointFiles(
  workspacePath: string,
  maxBytes: number = MAX_CHECKPOINT_FILE_BYTES,
): Promise<string[]> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return []
  const status = await git(workspacePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { GIT_OPTIONAL_LOCKS: '0' })
  if (!status.ok || !status.out) return []

  const entries = status.out.split('\0')
  const oversized: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (!entry || entry.length < 4) continue
    const code = entry.slice(0, 2)
    const path = entry.slice(3)
    if (/[RC]/u.test(code)) i++
    try {
      const info = await lstat(join(workspacePath, path))
      if (info.isFile() && info.size > maxBytes) oversized.push(path)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return oversized
}

/** Names a file the checkpoint left out, one JSON string per line of the commit message. */
const leftOutTrailer = 'Harness-Left-Out: '

/**
 * Files present when a checkpoint was taken that it does not contain.
 *
 * Their absence from the tree means "too large to save", not "did not exist",
 * so undo must leave them alone. The list lives in the commit so that no
 * restore path can receive a checkpoint without it.
 */
export async function checkpointLeftOut(workspacePath: string, ref: string): Promise<string[] | null> {
  const message = await git(workspacePath, ['show', '-s', '--format=%B', '--end-of-options', ref])
  if (!message.ok) return null
  return message.out.split('\n').filter(line => line.startsWith(leftOutTrailer))
    .map(line => JSON.parse(line.slice(leftOutTrailer.length)) as string)
}

const checkpointRefs = 'refs/harness/checkpoints'
/** How long an undo point is kept before Git may collect it. */
export const checkpointRetentionDays = 90

/** Drop references to undo points past the retention limit. Git collects their objects later. */
export async function pruneCheckpoints(workspacePath: string, now = Date.now()): Promise<number> {
  const listed = await git(workspacePath, ['for-each-ref', '--format=%(committerdate:unix) %(refname)', checkpointRefs])
  if (!listed.ok) return 0
  const cutoff = now / 1000 - checkpointRetentionDays * 86_400
  const expired = listed.out.split('\n').filter(Boolean).map(line => line.split(' ') as [string, string])
    .filter(([at]) => Number(at) < cutoff)
  if (!expired.length) return 0
  const deleted = await git(workspacePath, ['update-ref', '--stdin'], undefined, expired.map(([, name]) => `delete ${name}\n`).join(''))
  return deleted.ok ? expired.length : 0
}

export interface CaptureOptions {
  /** Changed files above this size are left out and recorded as such. */
  maxFileBytes?: number
  /** Keep a reference to the commit so Git's garbage collection cannot remove it. */
  retain?: boolean
}

/**
 * Snapshot the workspace, without disturbing it.
 *
 * Returns null rather than throwing when there is nothing to snapshot: a plain
 * directory and a repository with no commits are both ordinary situations, and
 * a turn must not fail because its workspace is not under version control.
 */
export async function capture(
  workspacePath: string,
  message = 'harness checkpoint',
  excluded: string[] = [],
  { maxFileBytes = MAX_CHECKPOINT_FILE_BYTES, retain = false }: CaptureOptions = {},
): Promise<CaptureResult> {
  const inside = await git(workspacePath, ['rev-parse', '--is-inside-work-tree', '--show-prefix'])
  if (!inside.ok || inside.out.trimEnd() !== 'true')
    return { ref: null, reason: 'not-a-repository' }

  const head = await git(workspacePath, ['rev-parse', 'HEAD'])
  // `commit-tree -p HEAD` needs a parent. An empty repository has none, and
  // capturing without one would produce a root commit whose revert semantics
  // differ from every other checkpoint's.
  if (!head.ok) return { ref: null, reason: 'no-commits' }

  const leftOut = (await findOversizedCheckpointFiles(workspacePath, maxFileBytes)).filter(path => withinScope(path, excluded))
  const tree = await snapshotTree(workspacePath, [...excluded, ...leftOut])
  if (!tree) return { ref: null, reason: 'git-failed' }
  const body = [message, ...(leftOut.length ? ['', ...leftOut.map(path => leftOutTrailer + JSON.stringify(path))] : [])].join('\n')
  // Checkpoints are internal Git objects. A user identity or signing key is unnecessary.
  const commit = await git(workspacePath, ['commit-tree', '--no-gpg-sign', tree, '-p', head.out.trim(), '-F', '-'], {
    GIT_AUTHOR_NAME: 'Harness',
    GIT_AUTHOR_EMAIL: 'checkpoint@harness.invalid',
    GIT_COMMITTER_NAME: 'Harness',
    GIT_COMMITTER_EMAIL: 'checkpoint@harness.invalid',
  }, body)
  if (!commit.ok) return { ref: null, reason: 'git-failed' }
  const ref = commit.out.trim()
  if (retain && !(await git(workspacePath, ['update-ref', `${checkpointRefs}/${ref}`, ref])).ok)
    return { ref: null, reason: 'git-failed' }
  return { ref, tree, ...(leftOut.length ? { leftOut } : {}) }
}

/** Git paths come from NUL-terminated output and are always repository-relative. */
function listedFiles(result: { ok: boolean, out: string }): Set<string> | null {
  if (!result.ok) return null
  return new Set(result.out.split('\0').filter(path => path && !path.endsWith('/')))
}

/** Plan removals before writing the snapshot, including checks for replaced directories. */
async function removableFiles(root: string, wanted: Set<string>, present: Set<string>): Promise<string[] | null> {
  const removals: string[] = []
  for (const path of present) {
    if (wanted.has(path)) continue
    const target = join(root, path)
    try {
      // Git can report indexed paths even when a parent directory has since
      // become a symlink. A rewind must never unlink through that symlink.
      const parent = dirname(target)
      if (await realpath(parent) !== parent || (await lstat(target)).isDirectory()) return null
      removals.push(target)
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
    }
  }
  return removals
}

interface RestorePlan {
  root: string
  commit: string
  wanted: Set<string>
  removals: string[]
  /** Paths this restore must not touch: nested repositories and files the checkpoint left out. */
  excluded: string[]
  leftOut: string[]
}

function failed(reason: string): RestoreResult {
  return { ok: false, restored: 0, removed: 0, reason }
}

function withinScope(path: string, excluded: string[]): boolean {
  return !excluded.some(folder => path === folder || path.startsWith(`${folder}/`))
}

async function prepareRestore(workspacePath: string, ref: string, scopeExcluded: string[] = []): Promise<RestorePlan | RestoreResult> {
  const root = await realpath(workspacePath).catch(() => null)
  const inside = root && await git(root, ['rev-parse', '--is-inside-work-tree', '--show-prefix'])
  if (!root || !inside || !inside.ok || inside.out.trimEnd() !== 'true') return failed('not a git repository')

  const exists = await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])
  if (!exists.ok) return failed(`unknown checkpoint: ${ref}`)
  const commit = exists.out.trim()
  const leftOut = await checkpointLeftOut(root, commit)
  if (!leftOut) return failed('could not read which files the checkpoint left out')
  const excluded = [...new Set([...scopeExcluded, ...leftOut])]
  const [tree, index] = await Promise.all([
    git(root, ['ls-tree', '-r', '-z', commit]),
    git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).then(listedFiles),
  ])
  if (!tree.ok || !index) return failed('could not safely enumerate files to restore')
  const gitlinks: string[] = []
  const wanted = new Set<string>()
  for (const record of tree.out.split('\0')) {
    const tab = record.indexOf('\t')
    if (tab === -1) continue
    const path = record.slice(tab + 1)
    if (record.startsWith('160000 ')) gitlinks.push(path)
    else if (withinScope(path, excluded)) wanted.add(path)
  }
  const protectedPaths = [...excluded, ...gitlinks]
  const present = new Set([...index].filter(path => withinScope(path, protectedPaths)))
  const removals = await removableFiles(root, wanted, present)
  if (!removals) return failed('could not safely enumerate files to restore')

  // A directory in place of a checkpoint file may hold ignored files or a
  // separately managed repository. An ignored file at the same path is also
  // outside the working-tree snapshot, so leave the current checkout intact.
  for (const path of wanted) {
    const target = join(root, path)
    try {
      const parent = dirname(target)
      if (await realpath(parent) !== parent) return failed('a checkpoint file has a replaced parent directory')
      const stat = await lstat(target)
      if (stat.isDirectory() || !present.has(path)) return failed('a checkpoint file conflicts with an existing path')
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return failed('could not inspect a checkpoint file')
    }
  }
  return { root, commit, wanted, removals, excluded, leftOut }
}

async function applyRestore({ root, commit, wanted, removals, leftOut }: RestorePlan): Promise<RestoreResult> {
  if (await realpath(root).catch(() => null) !== root) return failed('the checkout moved before the restore')
  const written = await withTemporaryIndex(async (env) => {
    if (!(await git(root, ['read-tree', commit], env)).ok) return false
    if (!wanted.size) return true
    return (await git(root, ['checkout-index', '-f', '-z', '--stdin'], env, [...wanted].join('\0') + '\0')).ok
  })
  if (!written) return failed('could not write the checkpoint back')

  let removed = 0
  for (const target of removals) {
    try {
      const parent = dirname(target)
      if (await realpath(parent) !== parent) throw new Error('unsafe parent path')
      await rm(target, { force: true })
      removed++
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      return { ok: false, restored: wanted.size, removed, reason: 'could not remove files created since the checkpoint' }
    }
  }
  return { ok: true, restored: wanted.size, removed, ...(leftOut.length ? { leftOut } : {}) }
}

/** Restore the working tree using a temporary index. The live index is preserved. */
export async function restore(workspacePath: string, ref: string, excluded: string[] = []): Promise<RestoreResult> {
  const plan = await prepareRestore(workspacePath, ref, excluded)
  return 'ok' in plan ? plan : applyRestore(plan)
}

export interface RepositoryRestoreTarget {
  path: string
  label: string
  ref: string
  excluded: string[]
}

interface RewindTarget {
  plan: RestorePlan
  label: string
  index: string
  head: string
  before: Buffer | null
  after: Buffer
  backup: string
  backupTree: string
  recoveryRef: string
  indexRecovery?: { ref: string, object: string }
}

export async function readIndex(path: string): Promise<Buffer | null> {
  try { return await readFile(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

/** Git honours the adjacent lock. Check the bytes again while holding it. */
export async function replaceIndex(path: string, expected: Buffer | null, next: Buffer | null): Promise<boolean> {
  const lock = `${path}.lock`
  const handle = await open(lock, 'wx').catch(() => null)
  if (!handle) return false
  let ownsLock = true
  try {
    const current = await readIndex(path)
    if (expected === null ? current !== null : current === null || !expected.equals(current)) return false
    if (next === null) await rm(path, { force: true })
    else {
      await handle.writeFile(next)
      await handle.sync()
      await handle.close()
      await rename(lock, path)
      ownsLock = false
    }
    return true
  }
  catch { return false }
  finally {
    await handle.close().catch(() => {})
    if (ownsLock) await rm(lock, { force: true }).catch(() => {})
  }
}

async function verifyPreparedCheckout(target: RewindTarget): Promise<void> {
  if (await realpath(target.plan.root).catch(() => null) !== target.plan.root)
    throw new Error(`The checkout moved while preparing the rewind in ${target.label}.`)
  const [lock, index, head] = await Promise.all([
    lstat(`${target.index}.lock`).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return null
    }),
    readIndex(target.index),
    git(target.plan.root, ['rev-parse', '--verify', 'HEAD']),
  ])
  const indexChanged = target.before ? !index || !index.equals(target.before) : index !== null
  if (lock || indexChanged || !head.ok || head.out.trim() !== target.head)
    throw new Error(`Git staging or the checked-out commit changed in ${target.label}.`)
  if (await snapshotTree(target.plan.root, target.plan.excluded) !== target.backupTree)
    throw new Error(`Files changed while preparing the rewind in ${target.label}.`)
}

export function rewindReference(operation: string): string {
  return `refs/harness/rewind/${new Bun.CryptoHasher('sha256').update(operation).digest('hex').slice(0, 24)}`
}

/** Preflight all checkouts and retain recovery objects before touching any. */
export async function restoreRepositories(
  scopes: RepositoryRestoreTarget[], operation: string, allowed: () => boolean, beforeRestore?: () => Promise<boolean>,
): Promise<RestoreResult> {
  const planned: RewindTarget[] = []
  const attempted: RewindTarget[] = []
  const updatedIndexes = new Set<RewindTarget>()
  const reference = rewindReference(operation)
  const retained = new Set<RewindTarget>()
  let restored = 0
  let removed = 0
  const leftOut: string[] = []
  let completed = false
  const cleanup = async () => {
    for (const target of planned) {
      if (retained.size) break
      await git(target.plan.root, ['update-ref', '-d', target.recoveryRef, target.backup])
      if (target.indexRecovery) await git(target.plan.root, ['update-ref', '-d', target.indexRecovery.ref, target.indexRecovery.object])
    }
  }
  try {
    for (const [position, scope] of scopes.entries()) {
      const plan = await prepareRestore(scope.path, scope.ref, scope.excluded)
      if ('ok' in plan) return failed(`${scope.label}: ${plan.reason}`)
      const [actual, baseline] = await Promise.all([
        git(plan.root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']),
        git(plan.root, ['rev-parse', '--verify', 'HEAD']),
      ])
      if (!actual.ok || !baseline.ok) return failed(`Could not read Git staging for ${scope.label}.`)
      const index = actual.out.trimEnd()
      const head = baseline.out.trim()
      const before = await readIndex(index)
      const after = await withTemporaryIndex(async (env) => {
        if (before) await writeFile(env.GIT_INDEX_FILE!, before)
        const paths = ['.', ...plan.excluded.map(path => `:(exclude,literal)${path}`)]
        if (!(await git(plan.root, ['reset', '--quiet', head, '--', ...paths], env)).ok) return null
        return readIndex(env.GIT_INDEX_FILE!)
      })
      if (!after) return failed(`Could not prepare the Git index for ${scope.label}.`)
      // This backup must hold every file the rewind can touch, whatever its size.
      const backup = await capture(plan.root, 'Harness pre-rewind recovery', plan.excluded, { maxFileBytes: Infinity })
      if (!backup.ref || !backup.tree) return failed(`Could not save the current files in ${scope.label}.`)
      const recoveryRef = `${reference}/${position}/files`
      const target: RewindTarget = { plan, label: scope.label, index, head, before, after, backup: backup.ref, backupTree: backup.tree, recoveryRef }
      if (!(await git(plan.root, ['update-ref', recoveryRef, backup.ref, ''])).ok)
        return failed(`Could not retain recovery files for ${scope.label}.`)
      planned.push(target)
      if (before) {
        const blob = await git(plan.root, ['hash-object', '-w', '--stdin'], undefined, before)
        const ref = `${reference}/${position}/index`
        const object = blob.out.trim()
        if (!blob.ok || !(await git(plan.root, ['update-ref', ref, object, ''])).ok)
          return failed(`Could not retain the recovery index for ${scope.label}.`)
        target.indexRecovery = { ref, object }
      }
    }
    if (beforeRestore) {
      if (!allowed()) return failed('The worktree is no longer available for rewind.')
      for (const target of planned) await verifyPreparedCheckout(target)
      if (!await beforeRestore()) return failed('The provider did not confirm the rewind.')
      // Codex can take time to respond. Recheck every checkout before touching any of them.
      for (const target of planned) {
        await verifyPreparedCheckout(target)
        const current = await prepareRestore(target.plan.root, target.plan.commit, target.plan.excluded)
        if ('ok' in current) return failed(`${target.label}: ${current.reason}`)
        if (current.root !== target.plan.root) return failed(`The checkout moved in ${target.label}.`)
        target.plan = current
      }
    }
    for (const target of planned) {
      if (!allowed()) throw new Error('The workspace is no longer available for rewind.')
      attempted.push(target)
      const result = await applyRestore(target.plan)
      if (!result.ok) throw new Error(`Could not restore ${target.label}. ${result.reason ?? ''}`)
      restored += result.restored
      removed += result.removed
      for (const path of result.leftOut ?? []) leftOut.push(scopes.length > 1 ? `${target.label}: ${path}` : path)
    }
    for (const target of planned) {
      const head = await git(target.plan.root, ['rev-parse', '--verify', 'HEAD'])
      if (!allowed() || !head.ok || head.out.trim() !== target.head || !await replaceIndex(target.index, target.before, target.after))
        throw new Error(`Could not update the staged state in ${target.label}.`)
      updatedIndexes.add(target)
    }
    completed = true
    return { ok: true, restored, removed, ...(leftOut.length ? { leftOut } : {}), cleanup }
  }
  catch (error) {
    for (const target of attempted.toReversed()) {
      const recovered = await restore(target.plan.root, target.backup, target.plan.excluded).catch(() => null)
      const indexRecovered = !updatedIndexes.has(target) || await replaceIndex(target.index, target.after, target.before).catch(() => false)
      if (!recovered?.ok || !indexRecovered) retained.add(target)
    }
    const message = error instanceof Error ? error.message : 'Could not rewind the repositories.'
    return failed(retained.size ? `${message} Recovery references remain under ${reference}.` : message)
  }
  finally {
    if (!completed) await cleanup()
  }
}
