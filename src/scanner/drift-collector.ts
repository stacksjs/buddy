import type { RegistryClient } from '../registry/registry-client'
import type { PackageFile } from '../types'
import type { Logger } from '../utils/logger'
import type { DeclaredRange, DriftInput } from './resolution-drift'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { mapWithConcurrency } from '../utils/concurrency'
import { ROOT } from './resolution-drift'

/** Dependency blocks that constrain what version may be installed. */
const CONSTRAINING_BLOCKS = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const

interface InstalledPackage {
  name: string
  version: string
  ranges: Array<{ name: string, range: string }>
}

/**
 * Gather the inputs resolution-drift analysis needs.
 *
 * Ranges come from two places: the manifests in the repository, and the
 * manifests of everything installed under `node_modules`. The second is what
 * makes the analysis worth running — a package held back by a dependant's
 * range is invisible from the repository's own manifests.
 *
 * @param packageFiles - Scanned manifests from the project
 * @param registry - Client used to list versions eligible for configured updates
 * @param projectPath - Directory containing `node_modules`
 * @param logger - Logger for diagnostics
 * @returns One input per installed package that also has published versions
 */
export async function collectDriftInputs(
  packageFiles: PackageFile[],
  registry: RegistryClient,
  projectPath: string,
  logger: Logger,
): Promise<DriftInput[]> {
  const installed = await readInstalledPackages(projectPath, logger)
  if (installed.length === 0)
    return []

  // Every range declared anywhere: the repository's own manifests first, then
  // each installed package's declarations about its dependencies.
  const declaredByPackage = new Map<string, DeclaredRange[]>()

  // Not named `declare`: that is a TypeScript contextual keyword, and Bun's
  // released parser (1.3.14) mis-parses a local binding using it, failing the
  // build several lines later with an unrelated "Unexpected }".
  const recordRange = (name: string, by: string, range: string): void => {
    const existing = declaredByPackage.get(name)
    const entry = { by, range }
    if (existing)
      existing.push(entry)
    else
      declaredByPackage.set(name, [entry])
  }

  const workspacePackageNames = new Set<string>()
  for (const file of packageFiles) {
    if (file.type !== 'package.json')
      continue

    try {
      const parsed = JSON.parse(file.content) as { name?: unknown }
      if (typeof parsed.name === 'string' && parsed.name.trim())
        workspacePackageNames.add(parsed.name.trim())
    }
    catch {
      // Ignore unparseable manifest content when extracting workspace name.
    }

    for (const dependency of file.dependencies) {
      if (dependency.type === 'engines')
        continue
      recordRange(dependency.name, ROOT, dependency.currentVersion)
    }
  }

  for (const pkg of installed) {
    // Workspace packages linked into node_modules belong to this repository,
    // so their ranges are local decisions (ROOT), not external caps.
    const owner = workspacePackageNames.has(pkg.name) ? ROOT : pkg.name
    for (const { name, range } of pkg.ranges)
      recordRange(name, owner, range)
  }

  const eligibleInstalled = installed.filter((pkg) => {
    const declared = declaredByPackage.get(pkg.name)
    return declared && declared.length > 0
  })

  const resolved = await mapWithConcurrency(
    eligibleInstalled,
    async (pkg): Promise<DriftInput | null> => {
      const declared = declaredByPackage.get(pkg.name)!
      try {
        // Advisory drift must use the same release line and prerelease policy
        // as actual updates, rather than treating all historical metadata as
        // install targets.
        const available = await registry.getReleaseVersions(pkg.name)
        if (available.length === 0)
          return null

        return {
          name: pkg.name,
          installed: pkg.version,
          available,
          declared,
        }
      }
      catch (error) {
        logger.debug(`Skipping drift analysis for ${pkg.name}: ${error}`)
        return null
      }
    },
    10,
  )

  return resolved.filter((entry): entry is DriftInput => entry !== null)
}

/**
 * Read every package installed at the top level of `node_modules`.
 *
 * Only the top level is walked: nested installs exist precisely because a
 * range conflicted, which is a different problem from a package being held
 * back, and walking them would multiply the work for little added signal.
 */
async function readInstalledPackages(projectPath: string, logger: Logger): Promise<InstalledPackage[]> {
  const modulesPath = join(projectPath, 'node_modules')
  const packages: InstalledPackage[] = []

  let entries: string[]
  try {
    entries = await readdir(modulesPath)
  }
  catch {
    logger.debug('No node_modules directory, skipping resolution drift analysis')
    return []
  }

  const directories: string[] = []
  for (const entry of entries) {
    if (entry.startsWith('.'))
      continue

    if (entry.startsWith('@')) {
      // Scoped packages nest one level deeper.
      try {
        const scoped = await readdir(join(modulesPath, entry))
        directories.push(...scoped.map(name => `${entry}/${name}`))
      }
      catch {
        continue
      }
      continue
    }

    directories.push(entry)
  }

  await Promise.all(directories.map(async (directory) => {
    try {
      const manifest = await Bun.file(join(modulesPath, directory, 'package.json')).json() as {
        name?: string
        version?: string
      } & Partial<Record<typeof CONSTRAINING_BLOCKS[number], Record<string, string>>>

      if (!manifest.name || !manifest.version)
        return
      // Skip npm alias directories (`alias -> npm:real-pkg@1.0.0`) so an alias
      // doesn't produce a duplicate InstalledPackage entry for `real-pkg`.
      if (manifest.name !== directory)
        return

      const ranges: Array<{ name: string, range: string }> = []
      for (const block of CONSTRAINING_BLOCKS) {
        const entries = manifest[block]
        if (!entries || typeof entries !== 'object')
          continue
        for (const [depName, depRange] of Object.entries(entries)) {
          if (typeof depRange === 'string' && depRange.trim())
            ranges.push({ name: depName, range: depRange })
        }
      }

      packages.push({ name: manifest.name, version: manifest.version, ranges })
    }
    catch {
      // A directory without a readable manifest is not an installed package.
    }
  }))

  return packages
}
