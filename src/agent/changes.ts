import type { FileChange } from '../types'
import { Buffer } from 'node:buffer'
import { lstat, realpath } from 'node:fs/promises'
import { basename, resolve, sep } from 'node:path'
import { runGit } from '../utils/git'
import { isLockfileManifest } from '../utils/lock-file'

/** A file that differs from where the workspace started. */
export interface ChangedEntry {
  path: string
  type: FileChange['type']
}

/** What a workspace looked like before an agent was let loose in it. */
export interface WorkspaceBaseline {
  /** Commit the workspace was on */
  commit: string
  /** Files changed since, leaving out those that were already different */
  changes: () => Promise<ChangedEntry[]>
}

const isMissing = (code: string): boolean => code === 'D'

/** Every file that differs from a commit, committed since or not. */
export async function changedSince(workspace: string, commit: string): Promise<ChangedEntry[]> {
  const [tracked, untracked] = await Promise.all([
    runGit(['diff', '--name-status', '--no-renames', '--no-ext-diff', '--relative', '-z', commit, '--'], workspace),
    runGit(['ls-files', '--others', '--exclude-standard', '-z'], workspace),
  ])

  const entries: ChangedEntry[] = []
  const fields = tracked.split('\0')
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const code = fields[index]!
    entries.push({
      path: fields[index + 1]!,
      type: isMissing(code) ? 'delete' : code === 'A' ? 'create' : 'update',
    })
  }
  for (const path of untracked.split('\0').filter(Boolean))
    entries.push({ path, type: 'create' })
  return entries
}

/**
 * Remember where a workspace starts, to tell later what was done in it.
 *
 * Taken from git rather than from the agent's own account of its work: an
 * agent that reports a file it did not touch, or omits one it did, would
 * otherwise decide what gets committed. Compared with a commit rather than
 * with the index, so work the agent committed itself counts too.
 *
 * @param workspace - Repository directory
 * @throws When the directory is not a git checkout with a commit
 */
export async function takeBaseline(workspace: string): Promise<WorkspaceBaseline> {
  const commit = (await runGit(['rev-parse', '--verify', 'HEAD'], workspace)).trim()
  const already = new Set((await changedSince(workspace, commit)).map(entry => entry.path))

  return {
    commit,
    changes: async () => (await changedSince(workspace, commit)).filter(entry => !already.has(entry.path)),
  }
}

/**
 * Read changed files back for committing.
 *
 * Symlinks and anything that resolves outside the workspace are left out: the
 * paths are the agent's doing.
 *
 * @param workspace - Repository directory
 * @param entries - Files to read
 */
export async function readChangedFiles(workspace: string, entries: ChangedEntry[]): Promise<FileChange[]> {
  const root = await realpath(workspace)
  const files: FileChange[] = []

  for (const { path, type } of entries) {
    if (type === 'delete') {
      files.push({ path, type, content: '' })
      continue
    }

    const absolute = resolve(root, path)
    const info = await lstat(absolute).catch(() => null)
    if (!info?.isFile() || !(await realpath(absolute)).startsWith(`${root}${sep}`))
      continue

    const bytes = Buffer.from(await Bun.file(absolute).arrayBuffer())
    const text = bytes.toString('utf8')
    const isExecutable = (info.mode & 0o111) !== 0
    files.push({
      path,
      type,
      ...(Buffer.from(text, 'utf8').equals(bytes) ? { content: text } : { content: bytes.toString('base64'), encoding: 'base64' }),
      ...(isExecutable || type === 'update' ? { executable: isExecutable } : {}),
    })
  }

  return files
}

/**
 * Render changes as a unified diff.
 *
 * @param workspace - Repository directory
 * @param commit - Commit to compare with
 * @param entries - Files to show
 */
export async function renderChanges(workspace: string, commit: string, entries: ChangedEntry[]): Promise<string> {
  const existing = entries.filter(entry => entry.type !== 'create').map(entry => entry.path)
  const parts = existing.length > 0
    ? [await runGit(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--relative', commit, '--', ...existing], workspace)]
    : []

  // Written out by hand, because git only shows files it knows about.
  for (const { path, content, encoding } of await readChangedFiles(workspace, entries.filter(entry => entry.type === 'create'))) {
    const lines = content.replace(/\n$/, '').split('\n')
    parts.push(encoding === 'base64'
      ? `new binary file ${path}\n`
      : `--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(line => `+${line}`).join('\n')}\n`)
  }
  return parts.join('')
}

/**
 * Take changes out of the workspace, so the next task starts where this did.
 *
 * Stashed rather than deleted: this can be somebody's own checkout.
 *
 * @param workspace - Repository directory
 * @param commit - Commit the workspace started from
 * @param entries - Files to put back
 * @param label - What the stash is called
 */
export async function setAside(workspace: string, commit: string, entries: ChangedEntry[], label: string): Promise<void> {
  // Work the agent committed itself becomes ordinary changes again.
  if ((await runGit(['rev-parse', 'HEAD'], workspace)).trim() !== commit)
    await runGit(['reset', '--quiet', commit], workspace)
  if (entries.length > 0)
    await runGit(['stash', 'push', '--quiet', '--include-untracked', '--message', label, '--', ...entries.map(entry => `:(top,literal)${entry.path}`)], workspace)
}

/**
 * Look at the workspace as it was before the agent changed it.
 *
 * @param workspace - Repository directory
 * @param baseline - Where the workspace started
 * @param look - What to do meanwhile; whatever it leaves behind is discarded
 * @returns What `look` returned, or null when there was nothing to take out
 */
export async function withoutChanges<T>(workspace: string, baseline: WorkspaceBaseline, look: () => Promise<T>): Promise<T | null> {
  const entries = await baseline.changes()
  if (entries.length === 0)
    return null
  await setAside(workspace, baseline.commit, entries, 'buddy: set aside to compare')
  try {
    return await look()
  }
  finally {
    const leftovers = await baseline.changes()
    if (leftovers.length > 0) {
      await setAside(workspace, baseline.commit, leftovers, 'buddy: left behind by a comparison')
      await runGit(['stash', 'drop', '--quiet'], workspace)
    }
    await runGit(['stash', 'pop', '--quiet'], workspace)
  }
}

/** Files that tell a package manager what to run or where to fetch from. */
const INSTALLER_SETTINGS = /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.[cm]?js|bunfig\.toml|pnpm-workspace\.ya?ml|auth\.json|pantry\.(?:jsonc?|toml))$/

/** Raised when bringing lock files up to date could run code an agent chose. */
export class UnsafeInstallError extends Error {
  constructor(reason: string) {
    super(`The lock files cannot be updated automatically, because the change ${reason}. A person has to review that part and commit it.`)
    this.name = 'UnsafeInstallError'
  }
}

/**
 * Refuse changes that would steer the package manager Buddy runs next.
 *
 * Lock files are regenerated with Buddy's own privileges, outside the isolation
 * the agent's commands get. Skipping install scripts is not enough there: a
 * setting can name a program to run, and a dependency fetched from a repository
 * can bring settings of its own.
 *
 * @param workspace - Repository directory
 * @param commit - Commit the workspace started from
 * @param entries - Files the agent changed
 * @throws {UnsafeInstallError} When a manifest changed along with such a setting
 */
export async function assertSafeToInstall(workspace: string, commit: string, entries: ChangedEntry[]): Promise<void> {
  const manifests = entries.filter(entry => isLockfileManifest(entry.path) && entry.type !== 'delete')
  if (manifests.length === 0)
    return

  const settings = entries.find(({ path }) => INSTALLER_SETTINGS.test(basename(path)) || /(?:^|\/)\.yarn\//.test(path))
  if (settings)
    throw new UnsafeInstallError(`also edits package manager settings (\`${settings.path}\`)`)

  for (const { path } of manifests.filter(entry => entry.path.endsWith('.json'))) {
    const before = installSources(await runGit(['show', `${commit}:./${path}`], workspace).catch(() => '{}'))
    const added = [...installSources(await Bun.file(resolve(workspace, path)).text())].find(source => !before.has(source))
    if (added)
      throw new UnsafeInstallError(`makes \`${path}\` install from \`${added}\``)
  }
}

/** Everything in a manifest that says where to install from, other than a registry version. */
function installSources(manifest: string): Set<string> {
  const { packageManager, repositories, ...fields } = JSON.parse(manifest) as Record<string, unknown>
  const sources = new Set([packageManager, repositories].filter(Boolean).map(value => typeof value === 'string' ? value : JSON.stringify(value)))

  const collect = (value: unknown): void => {
    if (typeof value === 'string' && /[/:]/.test(value) && !/^(?:catalog|npm|workspace):/.test(value))
      sources.add(value)
    else if (typeof value === 'object' && value !== null)
      Object.values(value).forEach(collect)
  }
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions', 'pnpm', 'catalog', 'catalogs'])
    collect(fields[key])
  // Bun also keeps catalogs under `workspaces`, beside a list of globs.
  const { catalog, catalogs } = (fields.workspaces ?? {}) as Record<string, unknown>
  collect(catalog)
  collect(catalogs)
  return sources
}
