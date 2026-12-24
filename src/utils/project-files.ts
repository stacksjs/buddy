import type { Dirent } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { shouldSkipPackageDirectory, shouldSkipRelativePackagePath } from './package-paths'

/**
 * List the files a project owns, in one walk of the tree.
 *
 * Installed dependencies, build output and dot directories are left out, and so
 * are links: what they point at is either listed already or not the project's.
 * Anything that cannot be read is skipped.
 *
 * @param root - Project directory
 * @returns Paths relative to `root`, forward-slash separated and sorted
 */
export async function listProjectFiles(root: string): Promise<string[]> {
  return walk(root, '', (name, path) => !shouldSkipPackageDirectory(name) && !shouldSkipRelativePackagePath(path))
}

/**
 * List the workflows and actions under `.github`, which {@link listProjectFiles}
 * leaves out with the other dot directories.
 *
 * @param root - Project directory
 * @returns Paths relative to `root`, forward-slash separated and sorted
 */
export async function listWorkflowFiles(root: string): Promise<string[]> {
  // A link is not a directory the project owns, at either level.
  const isOwn = async (directory: string): Promise<boolean> =>
    (await lstat(join(root, directory)).catch(() => null))?.isDirectory() ?? false
  if (!await isOwn('.github'))
    return []

  const found = await Promise.all(['.github/actions', '.github/workflows'].map(async directory =>
    await isOwn(directory) ? walk(root, directory, name => !shouldSkipPackageDirectory(name)) : []))
  return found.flat()
}

async function walk(
  root: string,
  directory: string,
  shouldEnter: (name: string, path: string) => boolean,
): Promise<string[]> {
  const entries = await readdir(join(root, directory), { withFileTypes: true }).catch((): Dirent[] => [])
  const found = await Promise.all(entries.map(async (entry): Promise<string[]> => {
    const path = directory ? `${directory}/${entry.name}` : entry.name
    const kind = await kindOf(entry, join(root, path))
    if (kind === 'file')
      return [path]
    return kind === 'directory' && shouldEnter(entry.name, path) ? walk(root, path, shouldEnter) : []
  }))
  return found.flat().sort()
}

/** Some file systems do not say what an entry is when they list it. */
async function kindOf(entry: Dirent, path: string): Promise<'file' | 'directory' | 'other'> {
  const isKnown = entry.isFile() || entry.isDirectory() || entry.isSymbolicLink()
    || entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()
  const stats = isKnown ? entry : await lstat(path).catch(() => null)
  if (stats?.isFile())
    return 'file'
  return stats?.isDirectory() ? 'directory' : 'other'
}
