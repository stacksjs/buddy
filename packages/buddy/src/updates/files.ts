import type { RunContext } from '../run-context'
import type { PackageUpdate } from '../types'
import fs from 'node:fs'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'
import { isLocationRange } from '../utils/dependency-file-parser'
import { isActionUpdate } from '../utils/helpers'
import { setJsonString } from '../utils/json-edit'
import { rewriteNpmRange } from '../utils/npm-range'

/**
 * Generate file changes for updates (package.json, dependency files, GitHub Actions, etc.)
 *
 * @param updates - Updates to write
 * @param root - Directory the manifests are read from; some ecosystems also
 * run their package manager there, so pass a base snapshot when the result
 * is going to a pull request
 * @returns Changed files, with repository-relative paths
 */
export async function generateAllFileUpdates(
  context: RunContext,
  updates: PackageUpdate[],
  root: string = context.projectPath,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

  // Handle package.json updates (merging both dependency and engine edits per file so
  // an engine update and a dependency update to the same `package.json` never overwrite each other).
  const packageJsonUpdates = updates.filter(update =>
    update.file.endsWith('package.json')
    && update.dependencyType !== 'engines'
    && update.dependencyType !== 'catalog'
    && !update.file.includes('.yaml')
    && !update.file.includes('.yml')
    && !update.file.includes('.github/workflows/'),
  )
  const engineUpdates = updates.filter(update => update.dependencyType === 'engines')
  const catalogUpdates = updates.filter(update => update.dependencyType === 'catalog')
  const { applyCatalogUpdates } = await import('../scanner/catalog-scan')

  const updatesByPackageFile = new Map<string, { deps: PackageUpdate[], engines: PackageUpdate[], catalogs: PackageUpdate[] }>()
  const ensureEntry = (file: string) => {
    let entry = updatesByPackageFile.get(file)
    if (!entry) {
      entry = { deps: [], engines: [], catalogs: [] }
      updatesByPackageFile.set(file, entry)
    }
    return entry
  }
  for (const update of packageJsonUpdates)
    ensureEntry(update.file).deps.push(update)
  for (const update of engineUpdates)
    ensureEntry(update.file).engines.push(update)
  // Bun keeps its catalogs in the root manifest, beside the dependencies.
  for (const update of catalogUpdates.filter(update => update.file.endsWith('package.json')))
    ensureEntry(update.file).catalogs.push(update)

  const applyEngineUpdatesFn = engineUpdates.length > 0
    ? (await import('../scanner/package-json-extras')).applyEngineUpdates
    : null

  // Process each package.json file once, combining dependency and engine edits
  const hasCustomProjectPath = root !== process.cwd()
  for (const [packageJsonPath, { deps: packageUpdates, engines: fileEngines, catalogs: fileCatalogs }] of updatesByPackageFile) {
    try {
      const resolvedPath = isAbsolute(packageJsonPath) || !hasCustomProjectPath
        ? packageJsonPath
        : join(root, packageJsonPath)
      const originalContent = fs.readFileSync(resolvedPath, 'utf-8')
      let packageJsonContent = applyCatalogUpdates(originalContent, fileCatalogs, 'package.json')

      if (fileEngines.length > 0 && applyEngineUpdatesFn) {
        packageJsonContent = applyEngineUpdatesFn(packageJsonContent, fileEngines)
        if (packageJsonContent === originalContent)
          context.logger.warn(`⚠️ No engine changes written to ${packageJsonPath}`)
      }

      if (packageUpdates.length > 0) {
        // Parse to understand structure
        const packageJson = JSON.parse(packageJsonContent)

        // Apply updates using string replacement to preserve formatting
        for (const update of packageUpdates) {
          let packageFound = false

          // Clean package name (remove dependency type info like "(dev)")
          const cleanPackageName = update.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')

          // Update the package in EVERY dependency section where it appears
          const dependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

          for (const section of dependencySections) {
            if (packageJson[section] && packageJson[section][cleanPackageName]) {
              const currentVersionInFile = packageJson[section][cleanPackageName]

              // A workspace, file, link, catalog or git range is left as it is.
              if (typeof currentVersionInFile !== 'string' || isLocationRange(currentVersionInFile)) {
                packageFound = true
                continue
              }

              packageFound = true

              // A pin is written exactly as configured. What others may bring is not
              // for this project to pin down, so peer ranges only widen.
              const isRange = /^(?:[\^~>=<]|v\d)/i.test(update.newVersion)
              const newVersion = section !== 'peerDependencies' && update.resolved?.constraint
                ? update.resolved.constraint
                : isRange
                  ? update.newVersion
                  : rewriteNpmRange(currentVersionInFile, update.newVersion, { widen: section === 'peerDependencies' })
              if (newVersion)
                packageJsonContent = setJsonString(packageJsonContent, [section, cleanPackageName], newVersion)
            }
          }

          if (!packageFound) {
            context.logger.warn(`Package ${cleanPackageName} not found in ${packageJsonPath}`)
          }
        }
      }

      if (packageJsonContent !== originalContent) {
        fileUpdates.push({
          path: packageJsonPath,
          content: packageJsonContent,
          type: 'update' as const,
        })
      }
    }
    catch (error) {
      context.logger.warn(`Failed to update ${packageJsonPath}:`, error)
    }
  }

  // Handle dependency file updates (deps.yaml, dev-deps.yaml, dependencies.yaml, pkgx.yaml, .deps.yaml, etc.)
  const { isDependencyFile, generateDependencyFileUpdates } = await import('../utils/dependency-file-parser')
  const dependencyFileUpdates = updates.filter((update) => {
    if (update.file.includes('.github/workflows/') || update.dependencyType === 'docker-image')
      return false
    const fileName = update.file.split('/').pop() || ''
    return isDependencyFile(update.file) || /(?:^|[-_.])(?:deps|dependencies)\.ya?ml$/i.test(fileName)
  })
  if (dependencyFileUpdates.length > 0) {
    try {
      // Pass only the dependency file updates to avoid cross-contamination
      const depFileUpdates = hasCustomProjectPath
        ? await generateDependencyFileUpdates(dependencyFileUpdates, root)
        : await generateDependencyFileUpdates(dependencyFileUpdates)
      fileUpdates.push(...depFileUpdates)
    }
    catch (error) {
      context.logger.error('Failed to generate dependency file updates:', error)
      // Continue with other updates even if dependency file updates fail
    }
  }

  // Handle Composer updates
  // Only process if we have composer updates to avoid unnecessary processing
  const composerUpdates = updates.filter(update =>
    update.file.endsWith('composer.json') || update.file.endsWith('composer.lock'),
  )
  if (composerUpdates.length > 0) {
    try {
      const { generateComposerUpdates } = await import('../utils/composer-parser')
      // Pass only the composer updates for this specific group to prevent cross-contamination
      const compUpdates = hasCustomProjectPath
        ? await generateComposerUpdates(composerUpdates, root)
        : await generateComposerUpdates(composerUpdates)
      fileUpdates.push(...compUpdates)
    }
    catch (error) {
      context.logger.error('Failed to generate Composer updates:', error)
      // Continue with other updates even if Composer updates fail
    }
  }

  // Handle GitHub Actions updates
  // Only process if we have GitHub Actions updates to avoid unnecessary processing
  const githubActionsUpdates = updates.filter(isActionUpdate)
  if (githubActionsUpdates.length > 0) {
    try {
      const { generateGitHubActionsUpdates } = await import('../utils/github-actions-parser')
      // Pass only the GitHub Actions updates for this specific group
      const ghActionsUpdates = hasCustomProjectPath
        ? await generateGitHubActionsUpdates(githubActionsUpdates, root)
        : await generateGitHubActionsUpdates(githubActionsUpdates)
      fileUpdates.push(...ghActionsUpdates)
    }
    catch (error) {
      context.logger.error('Failed to generate GitHub Actions updates:', error)
      // Continue with other updates even if GitHub Actions updates fail
    }
  }

  // Handle Dockerfile updates
  // Only process if we have Dockerfile updates to avoid unnecessary processing
  const dockerfileUpdates = updates.filter(update =>
    update.dependencyType === 'docker-image',
  )
  if (dockerfileUpdates.length > 0) {
    try {
      const { generateDockerfileUpdates } = await import('../utils/dockerfile-parser')
      // Pass only the Dockerfile updates for this specific group
      // Passed through so a digest on a private image can be re-resolved
      // with the same credentials the scan used to find the tag.
      // A workflow can have both, and the second write must keep the first.
      const dockerUpdates = await generateDockerfileUpdates(
        dockerfileUpdates,
        context.config.registries?.docker,
        hasCustomProjectPath ? root : undefined,
        fileUpdates,
      )
      for (const { path } of dockerUpdates) {
        const earlier = fileUpdates.findIndex(change => change.path === path)
        if (earlier !== -1)
          fileUpdates.splice(earlier, 1)
      }
      fileUpdates.push(...dockerUpdates)
    }
    catch (error) {
      context.logger.error('Failed to generate Dockerfile updates:', error)
      // Continue with other updates even if Dockerfile updates fail
    }
  }

  // Handle Zig manifest updates
  const zigManifestUpdates = updates.filter(update =>
    update.dependencyType === 'zig-dependencies',
  )
  if (zigManifestUpdates.length > 0) {
    try {
      const { generateZigManifestUpdates } = await import('../utils/zig-parser')
      const zigUpdates = hasCustomProjectPath
        ? await generateZigManifestUpdates(zigManifestUpdates, root)
        : await generateZigManifestUpdates(zigManifestUpdates)
      fileUpdates.push(...zigUpdates)
    }
    catch (error) {
      context.logger.error('Failed to generate Zig manifest updates:', error)
      // Continue with other updates even if Zig updates fail
    }
  }

  // pnpm catalog entries live in the workspace file, not in any package.json.
  for (const path of new Set(catalogUpdates.map(update => update.file).filter(file => !file.endsWith('package.json')))) {
    try {
      const original = await Bun.file(join(root, path)).text()
      const content = applyCatalogUpdates(original, catalogUpdates.filter(update => update.file === path), path)

      if (content === original)
        context.logger.warn(`⚠️ No catalog changes written to ${path}`)
      else
        fileUpdates.push({ path, content, type: 'update' })
    }
    catch (error) {
      context.logger.error('Failed to generate pnpm catalog updates:', error)
    }
  }

  fileUpdates.push(...await generateAdapterFileUpdates(context, updates, root))

  return fileUpdates
}

/**
 * Write updates for the ecosystems behind the adapter interface.
 *
 * Each adapter owns its own write, because every manifest format has its own
 * quoting and operator vocabulary — a shared rewriter would flatten a
 * Gemfile's `~>` into a pin and a Python `~=` into `==`.
 *
 * Updates are grouped by file so a manifest with several changed
 * dependencies is written once, and applied in sequence against the
 * accumulating content rather than against the original.
 *
 * @param updates - Every update in the group
 * @param root - Directory the manifests are read from
 * @returns File changes for the adapter-owned manifests
 */
export async function generateAdapterFileUpdates(
  context: RunContext,
  updates: PackageUpdate[],
  root: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const { adapterNamed } = await import('../ecosystems')

  const byFile = new Map<string, PackageUpdate[]>()
  for (const update of updates) {
    if (!adapterNamed(update.dependencyType))
      continue

    const existing = byFile.get(update.file)
    if (existing)
      existing.push(update)
    else
      byFile.set(update.file, [update])
  }

  const changes: Array<{ path: string, content: string, type: 'update' }> = []
  const ecosystems = new Set<string>()

  for (const [file, fileUpdates] of byFile) {
    const adapter = adapterNamed(fileUpdates[0].dependencyType)
    if (!adapter)
      continue

    ecosystems.add(adapter.name)

    try {
      const path = join(root, file)
      const original = await Bun.file(path).text()

      let content = original
      for (const update of fileUpdates) {
        content = adapter.applyUpdate(content, {
          name: update.name,
          currentVersion: update.currentVersion,
          newVersion: update.newVersion,
          section: update.dependencyType,
          ...(update.resolved?.hashes ? { hashes: update.resolved.hashes } : {}),
          ...(update.resolved?.constraint ? { constraint: update.resolved.constraint } : {}),
        })
      }

      // An unchanged file means no dependency matched, which is a parser or
      // writer disagreement rather than a no-op worth committing.
      if (content === original) {
        context.logger.warn(`⚠️ ${adapter.name}: no changes written to ${file}`)
        continue
      }

      changes.push({ path: file, content, type: 'update' })
    }
    catch (error) {
      context.logger.error(`Failed to write ${adapter.name} updates to ${file}:`, error)
    }
  }

  const lockfiles = await regenerateAdapterLockfiles(context, changes, [...ecosystems], root)
  // `go mod tidy` edits go.mod as well, and go.sum only matches the result.
  if (lockfiles.length > 0) {
    for (const change of changes)
      change.content = await Bun.file(join(root, change.path)).text().catch(() => change.content)
  }
  return [...changes, ...lockfiles]
}

/**
 * Bring the adapter ecosystems' lockfiles back in step with their manifests.
 *
 * `regenerateLockfiles` and every adapter's `postWrite` were written, tested
 * and exported, and nothing called them — so a Python, Rust, Go or Ruby
 * manifest was updated and its lockfile left describing the old version.
 * That is precisely the `lockfile-drift` failure `fix-ci` exists to
 * diagnose, arriving on a pull request buddy opened itself.
 *
 * The manifests are written to disk first because `postWrite` runs the
 * ecosystem's own tool against the working tree — it reads the file, not the
 * change about to be committed. That is why `root` should be a base snapshot
 * rather than a checkout somebody is working in.
 *
 * @param changes - Manifest changes already produced
 * @param ecosystems - Ecosystem names whose manifests changed
 * @param root - Directory to write the manifests and run the tools in
 * @returns File changes for the regenerated lockfiles
 */
export async function regenerateAdapterLockfiles(
  context: RunContext,
  changes: Array<{ path: string, content: string, type: 'update' }>,
  ecosystems: string[],
  root: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  if (changes.length === 0 || ecosystems.length === 0)
    return []

  const { regenerateLockfiles } = await import('../ecosystems')

  try {
    for (const change of changes)
      await Bun.write(join(root, change.path), change.content)
  }
  catch (error) {
    // Without the manifests on disk the tools would lock the old versions,
    // which is worse than leaving the lockfile alone.
    context.logger.warn(`⚠️ Could not stage manifests for lockfile regeneration: ${error}`)
    return []
  }

  const { regenerated, notes } = await regenerateLockfiles(root, ecosystems, undefined, changes.map(change => change.path))

  // A missing tool is reported rather than swallowed: the pull request will
  // carry a manifest its lockfile does not match, and that is worth saying.
  for (const note of notes)
    context.logger.info(`ℹ️ ${note}`)

  const locked: Array<{ path: string, content: string, type: 'update' }> = []

  for (const lockfile of regenerated) {
    try {
      locked.push({
        path: lockfile,
        content: await Bun.file(join(root, lockfile)).text(),
        type: 'update',
      })
      context.logger.info(`🔒 Regenerated ${lockfile}`)
    }
    catch (error) {
      context.logger.warn(`⚠️ Could not read the regenerated ${lockfile}: ${error}`)
    }
  }

  return locked
}
