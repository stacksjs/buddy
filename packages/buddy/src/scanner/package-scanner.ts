import type {
  Dependency,
  Logger,
  PackageFile,
} from '../types'
import { Glob } from 'bun'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import { BUILTIN_ADAPTERS } from '../ecosystems'
import { readManifests } from '../ecosystems/scan'
import { BuddyError } from '../types'
import { isDependencyFile, parseDependencyFile as parseDepFile } from '../utils/dependency-file-parser'
import { isDockerfile, parseDockerfile as parseDockerfileUtil } from '../utils/dockerfile-parser'
import { isGitHubActionsFile, parseGitHubActionsFile } from '../utils/github-actions-parser'
import { isComposeFile } from '../utils/image-references'
import { packageJsonDependencies } from './package-json'
import { parsePantryLockFile } from '../utils/pantry-parser'
import { listProjectFiles, listWorkflowFiles } from '../utils/project-files'
import { parseZigManifest } from '../utils/zig-parser'

/** Lock files whose resolved versions are read. */
const LOCK_FILES = ['bun.lock', 'bun.lockb', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']

export class PackageScanner {
  private ignoreGlobs: Glob[] = []

  constructor(
    private readonly projectPath: string,
    private readonly logger: Logger,
    ignorePaths?: string[],
  ) {
    // Initialize ignore patterns with Bun glob (normalizing leading ./ and \)
    if (ignorePaths && ignorePaths.length > 0) {
      this.ignoreGlobs = ignorePaths.map(pattern => new Glob(pattern.replaceAll('\\', '/').replace(/^\.\//, '')))
      this.logger.info(`Initialized ${this.ignoreGlobs.length} ignore patterns: ${ignorePaths.join(', ')}`)
    }
  }

  /**
   * Scan project directory for package files
   */
  async scanProject(): Promise<PackageFile[]> {
    this.logger.info('Scanning project for package files...')
    const startTime = Date.now()

    const packageFiles: PackageFile[] = []

    try {
      const files = await this.findProjectFiles()
      const named = (...names: string[]): string[] => files.filter(file => names.includes(posix.basename(file)))
      const parseAll = async (
        paths: string[],
        parse: (filePath: string) => Promise<PackageFile | null>,
        label?: string,
      ): Promise<void> => {
        for (const filePath of paths) {
          const packageFile = await parse.call(this, filePath)
          if (!packageFile)
            continue
          packageFiles.push(packageFile)
          if (label)
            this.logger.info(`📦 Parsed ${label}: ${filePath} with ${packageFile.dependencies.length} dependencies`)
        }
      }

      await parseAll(named('package.json'), this.parsePackageJsonFile)
      await parseAll(files.filter(isDependencyFile), this.parseDependencyFile)
      await parseAll(named(...LOCK_FILES), this.parseLockFile)
      await parseAll(named('composer.json', 'composer.lock'), this.parseComposerFile)
      await parseAll(files.filter(isGitHubActionsFile), this.parseGitHubActionsFile)

      const dockerfiles = files.filter(file => isDockerfile(posix.basename(file)) || isComposeFile(file))
      this.logger.info(`🔍 Found ${dockerfiles.length} Dockerfile(s) and Compose file(s): ${dockerfiles.join(', ')}`)
      await parseAll(dockerfiles, this.parseDockerfile, 'Dockerfile')

      const zigManifests = named('build.zig.zon')
      this.logger.info(`🔍 Found ${zigManifests.length} Zig manifest(s): ${zigManifests.join(', ')}`)
      await parseAll(zigManifests, this.parseZigManifestFile, 'Zig manifest')

      await parseAll(named('pantry.lock'), this.parsePantryLockFile, 'pantry.lock')

      packageFiles.push(...await this.readEcosystemManifests())

      const duration = Date.now() - startTime
      this.logger.success(`Found ${packageFiles.length} package files in ${duration}ms`)

      return packageFiles
    }
    catch (_error) {
      this.logger.error('Failed to scan project:', _error)
      throw new BuddyError(`Failed to scan project: ${_error instanceof Error ? _error.message : 'Unknown error'}`)
    }
  }

  /**
   * Parse a single package.json file
   */
  async parsePackageJsonFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      return {
        path: filePath,
        type: 'package.json',
        content,
        dependencies: packageJsonDependencies(content, this.getRelativePath(filePath)),
      }
    }
    catch (_error) {
      this.logger.warn(`Failed to parse package.json file ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Parse lock files (simplified for now)
   */
  async parseLockFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const fileName = filePath.split(/[/\\]/).pop() || ''
      // Avoid decoding binary `bun.lockb` as UTF-8 text.
      const content = fileName === 'bun.lockb' ? '' : await readFile(fullPath, 'utf-8')

      let type: PackageFile['type']

      if (fileName === 'bun.lock') {
        type = 'bun.lock'
      }
      else if (fileName === 'bun.lockb') {
        type = 'bun.lockb'
      }
      else if (fileName === 'package-lock.json') {
        type = 'package-lock.json'
      }
      else if (fileName === 'yarn.lock') {
        type = 'yarn.lock'
      }
      else if (fileName === 'pnpm-lock.yaml') {
        type = 'pnpm-lock.yaml'
      }
      else {
        return null
      }

      // For lock files, we'll extract basic dependency info
      // More sophisticated parsing would be needed for production use
      const dependencies = await this.extractLockFileDependencies(content, type, filePath)

      return {
        path: filePath,
        type,
        content,
        dependencies,
      }
    }
    catch (_error) {
      this.logger.warn(`Failed to parse lock file ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Parse a dependency file (deps.yaml, dependencies.yaml, etc.)
   */
  async parseDependencyFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      return await parseDepFile(filePath, content, fullPath)
    }
    catch (_error) {
      this.logger.warn(`Failed to parse dependency file ${filePath}:`, _error)
      return null
    }
  }

  /** Python, Rust, Go and Ruby manifests. */
  private async readEcosystemManifests(): Promise<PackageFile[]> {
    const found = await Promise.all(BUILTIN_ADAPTERS.map(async (adapter) => {
      const type = adapter.name as PackageFile['type'] & Dependency['type']
      const manifests = await readManifests(adapter, this.projectPath, {
        isIgnored: file => this.shouldIgnorePath(file),
        logger: this.logger,
      })
      return manifests.map(({ file, content, dependencies }): PackageFile => ({
        path: file,
        type,
        content,
        dependencies: dependencies.map(({ name, currentVersion, registry, metadata }) => ({
          name,
          currentVersion,
          type,
          file,
          ...(registry || metadata ? { metadata: { ...metadata, ...(registry ? { registry } : {}) } } : {}),
        })),
      }))
    }))
    return found.flat()
  }

  /** Every file in the project that is not ignored, from a single walk. */
  private async findProjectFiles(): Promise<string[]> {
    const files = [
      ...await listProjectFiles(this.projectPath),
      ...await listWorkflowFiles(this.projectPath),
    ]
    return files.filter(file => !this.shouldIgnorePath(file))
  }

  /**
   * Parse a GitHub Actions workflow file
   */
  async parseGitHubActionsFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      const result = await parseGitHubActionsFile(filePath, content)
      return result
    }
    catch (_error) {
      this.logger.warn(`Failed to parse GitHub Actions file ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Parse a Dockerfile
   */
  async parseDockerfile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      const result = await parseDockerfileUtil(filePath, content)
      return result
    }
    catch (_error) {
      this.logger.warn(`Failed to parse Dockerfile ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Parse a Zig manifest file (build.zig.zon)
   */
  async parseZigManifestFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      const result = await parseZigManifest(filePath, content)
      return result
    }
    catch (_error) {
      this.logger.warn(`Failed to parse Zig manifest ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Parse a Composer file (composer.json or composer.lock)
   */
  async parseComposerFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      const { parseComposerFile } = await import('../utils/composer-parser')
      const result = await parseComposerFile(filePath, content)
      return result
    }
    catch (_error) {
      this.logger.warn(`Failed to parse Composer file ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Parse a pantry.lock file
   */
  async parsePantryLockFile(filePath: string): Promise<PackageFile | null> {
    try {
      const fullPath = join(this.projectPath, filePath)
      const content = await readFile(fullPath, 'utf-8')
      return await parsePantryLockFile(filePath, content)
    }
    catch (_error) {
      this.logger.warn(`Failed to parse pantry.lock file ${filePath}:`, _error)
      return null
    }
  }

  /**
   * Extract dependencies from lock files (basic implementation)
   */
  private async extractLockFileDependencies(
    content: string,
    type: PackageFile['type'],
    filePath: string,
  ): Promise<Dependency[]> {
    const dependencies: Dependency[] = []

    // This is a simplified implementation
    // In production, you'd want proper parsers for each lock file format
    if (type === 'package-lock.json') {
      try {
        const lockData = JSON.parse(content)
        if (lockData.packages) {
          for (const [packagePath, packageInfo] of Object.entries(lockData.packages)) {
            if (packagePath && packagePath !== '' && packageInfo && typeof packageInfo === 'object') {
              const pkg = packageInfo as any
              if (pkg.link)
                continue
              if (typeof pkg.version === 'string' && pkg.version) {
                const nmIdx = packagePath.lastIndexOf('node_modules/')
                // Skip local workspace entries that are not under node_modules.
                if (nmIdx === -1)
                  continue
                const name = typeof pkg.name === 'string' && pkg.name.trim()
                  ? pkg.name.trim()
                  : packagePath.slice(nmIdx + 'node_modules/'.length)

                dependencies.push({
                  name,
                  currentVersion: pkg.version,
                  type: pkg.dev ? 'devDependencies' : 'dependencies',
                  file: this.getRelativePath(filePath),
                })
              }
            }
          }
        }
      }
      catch (_error) {
        this.logger.warn(`Failed to parse package-lock.json:`, _error)
      }
    }

    // Add more lock file parsers as needed

    return dependencies
  }

  /**
   * Check if a path should be ignored based on glob patterns
   */
  private shouldIgnorePath(filePath: string): boolean {
    if (this.ignoreGlobs.length === 0) {
      return false
    }

    // If the path is already relative, normalize it directly; otherwise convert from absolute.
    const relativePath = isAbsolute(filePath)
      ? this.getRelativePath(filePath)
      : filePath.split(sep).join('/').replace(/^\.\//, '')

    // Check if any ignore pattern matches this path
    for (const glob of this.ignoreGlobs) {
      if (glob.match(relativePath)) {
        this.logger.debug(`Ignoring path: ${relativePath} (matched pattern)`)
        return true
      }
    }

    return false
  }

  /**
   * Get relative path from project root (without double-relativizing paths that are already relative)
   */
  private getRelativePath(filePath: string): string {
    if (!isAbsolute(filePath))
      return filePath.split(sep).join('/').replace(/^\.\//, '')
    const relativePath = relative(this.projectPath, filePath)
    // Normalize path separators to forward slashes for consistency
    return relativePath.split(sep).join('/')
  }

  /**
   * Get total dependency count across all files
   */
  async getDependencyCount(): Promise<number> {
    const packageFiles = await this.scanProject()
    return packageFiles.reduce((total, file) => total + file.dependencies.length, 0)
  }

  /**
   * Get unique dependencies across all files
   */
  async getUniqueDependencies(): Promise<Dependency[]> {
    const packageFiles = await this.scanProject()
    const allDeps = packageFiles.flatMap(file => file.dependencies)

    // Remove duplicates based on name
    const uniqueDeps = allDeps.filter((dep, index, self) =>
      index === self.findIndex(d => d.name === dep.name),
    )

    return uniqueDeps
  }
}
