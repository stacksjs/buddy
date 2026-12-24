import type { ResolutionPin } from './package-json-extras'
import type { PackageFile, PackageUpdate } from '../types'
import type { Logger } from '../utils/logger'
import { join, posix } from 'node:path'
import { lockfileEcosystem } from '../services/lockfile-graph'
import { WORKSPACE_FILE, WORKSPACE_FILE_ALT } from './catalog-scan'
import { collectResolutionPins, pinBlocksUpdate } from './package-json-extras'

/** Dependencies an npm override decides about; it never reaches an image or a crate. */
const NPM_TYPES = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'catalog'])

/**
 * Leave out updates an override would undo at install time.
 *
 * Package managers read overrides from the root of a workspace only, so one in
 * a member does nothing, and one in a project with a lock file of its own says
 * nothing about its neighbours. An override that applies under one parent does
 * not hold a direct dependency either.
 *
 * @param updates - Candidates
 * @param packageFiles - Everything the scan read
 * @param projectPath - Directory the files are in
 * @param logger - Told what was left out, and why
 * @returns The updates that would take effect
 */
export async function dropOverridden<T extends PackageUpdate>(
  updates: T[],
  packageFiles: PackageFile[],
  projectPath: string,
  logger: Logger,
): Promise<T[]> {
  const locked = new Set(packageFiles.filter(({ path }) => lockfileEcosystem(path) === 'npm').map(({ path }) => posix.dirname(path)))
  const roots = new Map<string, Map<string, ResolutionPin>>()
  for (const { path, type, content } of packageFiles) {
    const directory = posix.dirname(path)
    if (type !== 'package.json' || (directory !== '.' && !locked.has(directory)))
      continue
    const pins = [...manifestPins(content), ...await workspacePins(join(projectPath, directory))]
    roots.set(directory, new Map(pins.filter(pin => !pin.isScoped).map(pin => [pin.name, pin])))
  }

  return updates.filter((update) => {
    if (!NPM_TYPES.has(update.dependencyType))
      return true
    const pin = rootOf(update.file, roots)?.get(update.name)
    // One whose range already admits the new version is not in the way.
    if (!pin || !pinBlocksUpdate(pin, update.newVersion))
      return true
    logger.info(`🔒 Skipping ${update.name} → ${update.newVersion}: ${pin.field} pins it to ${pin.version}, which would win at install time`)
    return false
  })
}

/** The overrides of the closest root above a file. */
function rootOf(file: string, roots: Map<string, Map<string, ResolutionPin>>): Map<string, ResolutionPin> | undefined {
  let directory = posix.dirname(file)
  while (!roots.has(directory) && directory !== '.')
    directory = posix.dirname(directory)
  return roots.get(directory)
}

function manifestPins(content: string): ResolutionPin[] {
  try {
    return collectResolutionPins(JSON.parse(content))
  }
  catch {
    // The scanner has already reported a manifest that does not parse.
    return []
  }
}

/** pnpm 10 keeps its overrides beside its workspace settings. */
async function workspacePins(directory: string): Promise<ResolutionPin[]> {
  for (const name of [WORKSPACE_FILE, WORKSPACE_FILE_ALT]) {
    const file = Bun.file(join(directory, name))
    if (!await file.exists())
      continue
    try {
      const { overrides } = (Bun.YAML.parse(await file.text()) ?? {}) as { overrides?: unknown }
      return collectResolutionPins({ overrides }).map(pin => ({ ...pin, field: `${name} overrides` }))
    }
    catch {
      return []
    }
  }
  return []
}
