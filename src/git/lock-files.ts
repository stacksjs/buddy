import type { FileChange } from '../types'
import type { Logger } from '../utils/logger'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { normalizeRepositoryPath } from '../utils/file-changes'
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

    for (const [index, file] of files.entries()) {
      const target = join(snapshot.path, changed[index]!)
      if (file.type === 'delete')
        await Bun.file(target).delete().catch(() => {})
      else
        await Bun.write(target, file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : file.content)
    }

    const { lockFiles, failures } = await regenerateLockFiles(changed, snapshot.path)
    if (failures.length > 0) {
      throw new LockfileRegenerationError(
        `Lock file regeneration failed; refusing to open PR with stale lockfiles.\n${failures.map(failure => `  - ${failure}`).join('\n')}`,
      )
    }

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
