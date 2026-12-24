import type { FileChange } from '../types'
import { Buffer } from 'node:buffer'
import { lstat, realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { runGit } from '../utils/git'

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
    files.push(Buffer.from(text, 'utf8').equals(bytes)
      ? { path, type, content: text }
      : { path, type, content: bytes.toString('base64'), encoding: 'base64' })
  }

  return files
}
