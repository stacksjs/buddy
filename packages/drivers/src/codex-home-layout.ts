// Adapted from apps/server/src/provider/Drivers/CodexHomeLayout.ts in T3 Code
// at 431da7f4e55b82b386e68a9f32c543fac2efedf5. See T3CODE-LICENSE.md.
import type { DriverConfig } from './types'
import { lstat, mkdir, readlink, realpath, symlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { providerConfigPath } from './cli-driver'

const SHARED_DIRECTORIES = [
  'sessions',
  'archived_sessions',
  'sqlite',
  'shell_snapshots',
  'worktrees',
  'thread-writer-locks',
] as const
const PRIVATE_FILES = ['auth.json', 'auth.lock', 'models_cache.json'] as const

export class CodexHomeLayoutError extends Error {}

function contains(parent: string, path: string): boolean {
  const suffix = relative(parent, path)
  return !suffix || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix))
}

function requireSeparateHomes(shared: string, privateHome: string): void {
  if (contains(shared, privateHome) || contains(privateHome, shared))
    throw new CodexHomeLayoutError('Codex shared and private homes must be separate directories.')
}

async function metadata(path: string) {
  try {
    return await lstat(path)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function shareDirectory(home: string, shared: string, name: string): Promise<void> {
  const link = join(home, name)
  const target = join(shared, name)
  const source = await metadata(target)
  if (!source?.isDirectory())
    throw new CodexHomeLayoutError(`Codex shared entry ${name} must be a real directory.`)

  try {
    await symlink(target, link, 'dir')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if ((await metadata(link))?.isSymbolicLink()
      && resolve(dirname(link), await readlink(link)) === target) return
    throw new CodexHomeLayoutError(`Codex private home already contains a different ${name} entry.`)
  }
}

/** Prepare an explicitly configured private login home backed by shared Codex sessions. */
export async function prepareCodexHome(config: DriverConfig): Promise<void> {
  if (!config.codexSharedHome) return
  if (!config.home?.trim() || config.chatGptPlan)
    throw new CodexHomeLayoutError('A shared Codex session home requires a separate native login home.')
  const shared = providerConfigPath(config.workspacePath, config.codexSharedHome)
  const privateHome = providerConfigPath(config.workspacePath, config.home)
  requireSeparateHomes(shared, privateHome)
  await mkdir(shared, { recursive: true, mode: 0o700 })
  await mkdir(privateHome, { recursive: true, mode: 0o700 })
  const sharedRoot = await realpath(shared)
  const privateRoot = await realpath(privateHome)
  requireSeparateHomes(sharedRoot, privateRoot)

  for (const name of PRIVATE_FILES) {
    const entry = await metadata(join(privateRoot, name))
    if (entry && (!entry.isFile() || entry.nlink !== 1))
      throw new CodexHomeLayoutError(`Codex private home must keep ${name} as a private regular file.`)
  }
  for (const name of SHARED_DIRECTORIES) {
    try {
      await mkdir(join(sharedRoot, name), { mode: 0o700 })
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    await shareDirectory(privateRoot, sharedRoot, name)
  }
}
