import type { FileChange } from '../types'
import type { Logger } from '../utils/logger'
import type { BaseSnapshot } from '../utils/worktree'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { fileChangeBytes, normalizeRepositoryPath } from '../utils/file-changes'
import { isLockfileManifest, missingLockFiles, regenerateLockFiles } from '../utils/lock-file'
import { withBaseSnapshot } from '../utils/worktree'

/** A manifest change whose lock files could not be brought along. */
export class LockfileRegenerationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LockfileRegenerationError'
  }
}

/** Where a change is going, and the checkout it can be prepared in. */
export interface LockFileContext {
  /** Checkout of the repository */
  projectPath: string
  /** Branch the change is based on */
  baseBranch: string
  /** Destination for progress output */
  logger: Logger
}

/**
 * Apply changes to a throwaway checkout and run its package managers there.
 *
 * @returns Lock files the package managers wrote, whether or not they changed
 * @throws {LockfileRegenerationError} When a package manager fails
 */
async function regenerateIn(root: string, files: FileChange[]): Promise<string[]> {
  const changed = files.map(file => normalizeRepositoryPath(file.path))
  for (const [index, file] of files.entries()) {
    const target = join(root, changed[index]!)
    if (file.type === 'delete')
      await Bun.file(target).delete().catch(() => {})
    else
      await Bun.write(target, fileChangeBytes(file))
  }

  const { lockFiles, failures } = await regenerateLockFiles(changed, root)
  if (failures.length > 0) {
    throw new LockfileRegenerationError(
      `Lock file regeneration failed; refusing to open PR with stale lockfiles.\n${failures.map(failure => `  - ${failure}`).join('\n')}`,
    )
  }
  return lockFiles
}

/**
 * Pick out the lock files a set of changes really alters.
 *
 * A lock file beside a changed manifest need not record what changed in it:
 * a `pantry.lock` that lists system packages only stays as it is through every
 * npm update. Only running the package manager tells.
 *
 * @param candidates - Lock files that may be out of date
 * @param files - Changes to the manifests they belong to
 * @param snapshot - Unmodified checkout of the base branch; it is reset afterwards
 * @returns The candidates that come out different, or all of them when there is no checkout to try it in
 * @throws {LockfileRegenerationError} When a package manager fails
 */
export async function outdatedLockFiles(candidates: string[], files: FileChange[], snapshot: BaseSnapshot): Promise<string[]> {
  if (candidates.length === 0 || !snapshot.isolated)
    return candidates

  const read = (): Promise<Buffer[]> => Promise.all(candidates.map(async path => Buffer.from(await Bun.file(join(snapshot.path, path)).arrayBuffer())))
  try {
    const before = await read()
    await regenerateIn(snapshot.path, files)
    const after = await read()
    return candidates.filter((_, index) => !before[index]!.equals(after[index]!))
  }
  finally {
    await snapshot.reset()
  }
}

/**
 * Add the lock files a set of changes invalidates.
 *
 * For providers that commit through an API, which cannot run a package
 * manager. The changes are applied to a throwaway checkout of the base branch,
 * the package managers run there, and what they wrote joins the commit.
 *
 * @param files - Changes about to be committed
 * @param context - Where they are going
 * @returns The changes, with regenerated lock files in place of stale ones
 * @throws {LockfileRegenerationError} When a lock file would not match its manifest
 */
export async function withLockFiles(files: FileChange[], context: LockFileContext): Promise<FileChange[]> {
  const changed = files.map(file => normalizeRepositoryPath(file.path))
  if (!changed.some(isLockfileManifest))
    return files

  return withBaseSnapshot(context, async (snapshot) => {
    if (!snapshot.isolated) {
      const missing = missingLockFiles(changed, snapshot.path)
      if (missing.length > 0)
        throw new LockfileRegenerationError(`Regenerating ${missing.join(', ')} needs git and a checkout of the repository; refusing to commit manifests without.`)
      return files
    }

    const lockFiles = await regenerateIn(snapshot.path, files)
    const regenerated = await Promise.all(lockFiles.map(async (path): Promise<FileChange> => {
      const content = Bun.file(join(snapshot.path, path))
      // Bun's older lock file is binary, and text would mangle it.
      return path.endsWith('.lockb')
        ? { path, content: Buffer.from(await content.arrayBuffer()).toString('base64'), type: 'update', encoding: 'base64' }
        : { path, content: await content.text(), type: 'update' }
    }))
    const replaced = new Set(lockFiles)
    return [...files.filter((_, index) => !replaced.has(changed[index]!)), ...regenerated]
  })
}
