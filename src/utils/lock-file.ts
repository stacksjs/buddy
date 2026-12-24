import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { redact } from '../ai/redact'
import { npmrcServiceTokens, PRIVATE_ENV_KEYS } from './endpoints'
import { runGit } from './git'
import { getDefaultLogger } from './logger'

export type PackageManagerType = 'bun' | 'npm' | 'yarn' | 'pnpm' | 'composer' | 'pantry'

export interface LockFileResult {
  success: boolean
  packageManager: PackageManagerType
  message: string
}

/**
 * All lock file names that may need to be staged after regeneration
 */
export function getAllLockFilePaths(): string[] {
  return [
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'composer.lock',
    'pantry.lock',
  ]
}

/**
 * Build the child environment for lockfile regeneration, stripping VCS and AI
 * secrets: package managers parse third-party manifests and registries.
 *
 * @param source - Environment to start from
 * @param needed - Secrets to keep because the project's registry takes them
 */
export function buildLockFileEnv(
  source: NodeJS.ProcessEnv = process.env,
  needed: ReadonlySet<string> = new Set(),
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!PRIVATE_ENV_KEYS.has(key.toUpperCase()) || needed.has(key))
      env[key] = value
  }
  env.CI = 'true'
  return env
}

/**
 * Get the install command for a given package manager.
 *
 * Always disables lifecycle scripts (`--ignore-scripts` / `--no-scripts`) so
 * regenerating a lockfile never executes untrusted package postinstall code.
 *
 * @param packageManager - The package manager to use
 * @param packages - Packages whose constraints changed. Only Composer needs
 * them: it refuses to lock a changed constraint it was not told to resolve.
 */
export function getInstallCommand(
  packageManager: PackageManagerType,
  packages: string[] = [],
): { command: string, args: string[] } {
  switch (packageManager) {
    case 'bun':
      return { command: 'bun', args: ['install', '--lockfile-only', '--ignore-scripts'] }
    case 'npm':
      return { command: 'npm', args: ['install', '--package-lock-only', '--ignore-scripts'] }
    case 'yarn':
      return { command: 'yarn', args: ['install', '--ignore-scripts'] }
    case 'pnpm':
      return { command: 'pnpm', args: ['install', '--lockfile-only', '--ignore-scripts'] }
    case 'composer':
      return {
        command: 'composer',
        args: [
          'update',
          ...(packages.length > 0 ? [...packages, '--with-all-dependencies'] : ['--lock']),
          '--no-install',
          '--no-scripts',
          '--no-interaction',
          // The runner is not the machine the project runs on.
          '--ignore-platform-req=ext-*',
          '--ignore-platform-req=lib-*',
        ],
      }
    case 'pantry':
      // Scripts are skipped because a project's postinstall is not lockfile
      // work: in a Stacks app it seeds the local database.
      return { command: 'pantry', args: ['install', '--ignore-scripts', '--quiet'] }
  }
}

/**
 * Composer packages whose constraint is not the one `composer.lock` was made for.
 *
 * Read against `composer.json` as it stood when the lock file last changed,
 * which covers an edit that is not committed yet as well as one that was
 * committed without its lock file.
 *
 * @param cwd - Directory holding `composer.json`
 * @returns Package names, empty when the history cannot say
 */
export async function changedComposerPackages(cwd: string): Promise<string[]> {
  interface Manifest { 'require'?: Record<string, string>, 'require-dev'?: Record<string, string> }
  const constraints = (content: string): Record<string, string> => {
    const manifest = JSON.parse(content) as Manifest
    return { ...manifest['require-dev'], ...manifest.require }
  }

  try {
    const locked = (await runGit(['log', '-1', '--format=%H', '--', 'composer.lock'], cwd)).trim() || 'HEAD'
    const before = constraints(await runGit(['show', `${locked}:./composer.json`], cwd))
    const after = constraints(await Bun.file(join(cwd, 'composer.json')).text())
    // Platform requirements have no vendor and cannot be updated.
    return Object.keys(after).filter(name => /^[\w.-]+\/[\w.-]+$/.test(name) && !name.startsWith('-') && after[name] !== before[name])
  }
  catch (error) {
    getDefaultLogger().debug(`Could not tell which Composer constraints changed: ${error}`)
    return []
  }
}

/**
 * Regenerate lock file by running the appropriate install command.
 * Non-fatal: catches errors, logs warnings, returns a result object.
 * @param packageManager - The package manager to use
 * @param cwd - Working directory to run the command in
 * @param timeoutMs - Timeout in milliseconds (default: 5 minutes)
 */
export async function regenerateLockFile(
  packageManager: PackageManagerType,
  cwd: string,
  timeoutMs: number = 5 * 60 * 1000,
): Promise<LockFileResult> {
  const packages = packageManager === 'composer' ? await changedComposerPackages(cwd) : []
  const { command, args } = getInstallCommand(packageManager, packages)

  getDefaultLogger().info(`🔄 Regenerating lock file with ${packageManager} (${command} ${args.join(' ')})...`)

  return new Promise<LockFileResult>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: 'pipe',
      env: buildLockFileEnv(process.env, npmrcServiceTokens(cwd)),
    })

    let stderr = ''
    let killed = false
    let exited = false
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const timeout = setTimeout(() => {
      killed = true
      getDefaultLogger().warn(`⚠️ ${packageManager} install timed out after ${timeoutMs / 1000}s, sending SIGTERM...`)
      child.kill('SIGTERM')

      // Escalate to SIGKILL after 10 seconds if the child still has not exited.
      // (`child.killed` becomes true as soon as SIGTERM is sent, so track `exited` instead.)
      killTimer = setTimeout(() => {
        if (!exited) {
          getDefaultLogger().warn(`⚠️ ${packageManager} install did not exit after SIGTERM, sending SIGKILL...`)
          child.kill('SIGKILL')
        }
      }, 10_000)
    }, timeoutMs)

    // Drain stdout without accumulating unbounded memory.
    child.stdout?.resume()

    child.stderr?.on('data', (data) => {
      if (stderr.length < 4096)
        stderr += data.toString()
    })

    child.on('close', (code) => {
      exited = true
      clearTimeout(timeout)
      if (killTimer)
        clearTimeout(killTimer)

      if (killed) {
        resolve({
          success: false,
          packageManager,
          message: `Lock file regeneration timed out after ${timeoutMs / 1000}s`,
        })
        return
      }

      if (code === 0) {
        getDefaultLogger().info(`✅ Lock file regenerated successfully with ${packageManager}`)
        resolve({
          success: true,
          packageManager,
          message: `Lock file regenerated successfully`,
        })
      }
      else {
        const safeStderr = redact(stderr)
        getDefaultLogger().warn(`⚠️ ${packageManager} install exited with code ${code}`)
        if (safeStderr)
          getDefaultLogger().warn(`   stderr: ${safeStderr.slice(0, 500)}`)
        resolve({
          success: false,
          packageManager,
          message: `Install exited with code ${code}: ${safeStderr.slice(0, 200)}`,
        })
      }
    })

    child.on('error', (error) => {
      exited = true
      clearTimeout(timeout)
      if (killTimer)
        clearTimeout(killTimer)
      getDefaultLogger().warn(`⚠️ Failed to run ${command}: ${error.message}`)
      resolve({
        success: false,
        packageManager,
        message: `Failed to run ${command}: ${error.message}`,
      })
    })
  })
}

/**
 * Pantry's own manifests. A change to one of these only reaches `pantry.lock`.
 */
const PANTRY_MANIFESTS = new Set([
  'deps.yaml',
  'deps.yml',
  'dependencies.yaml',
  'dependencies.yml',
  'pkgx.yaml',
  'pkgx.yml',
  '.deps.yaml',
  '.deps.yml',
  'pantry.jsonc',
  'pantry.json',
  'pantry.toml',
])
const PNPM_WORKSPACE_MANIFESTS = new Set(['pnpm-workspace.yaml', 'pnpm-workspace.yml'])
const JS_PACKAGE_MANAGERS = ['bun', 'pnpm', 'yarn', 'npm'] as const
type FileExists = (path: string) => boolean

/** Whether changing this manifest can invalidate a dependency lockfile. */
export function isLockfileManifest(path: string): boolean {
  const name = path.split('/').at(-1) ?? ''
  return name === 'package.json'
    || name === 'composer.json'
    || PNPM_WORKSPACE_MANIFESTS.has(name)
    || PANTRY_MANIFESTS.has(name)
}

/**
 * Examine which manifest files were updated to determine which package managers
 * need lock file regeneration.
 *
 * `pantry.lock` records npm resolutions alongside system packages, so a
 * `package.json` bump leaves it describing the old version just as surely as
 * `bun.lock`. Pantry is therefore required whenever the project has a
 * `pantry.lock` and any manifest it reads changed, and it is ordered last:
 * it reconciles against the JS lockfile, which has to be regenerated first.
 *
 * @param updatedFilePaths - List of file paths that were updated
 * @param cwd - Project root whose lock files decide the managers
 */
export function detectRequiredPackageManagers(updatedFilePaths: string[], cwd: string = process.cwd(), exists: FileExists = existsSync): PackageManagerType[] {
  const managers: Set<PackageManagerType> = new Set()
  let pantryInputChanged = false

  for (const filePath of updatedFilePaths) {
    const fileName = filePath.split('/').pop() || ''

    if (fileName === 'package.json') {
      // Detect the JS package manager from lock files on disk
      managers.add(JS_PACKAGE_MANAGERS.find(manager => lockFileFor(manager, cwd, exists)) ?? 'bun')
      pantryInputChanged = true
    }

    if (PNPM_WORKSPACE_MANIFESTS.has(fileName) && lockFileFor('pnpm', cwd, exists)) {
      managers.add('pnpm')
    }

    if (fileName === 'composer.json') {
      managers.add('composer')
    }

    if (PANTRY_MANIFESTS.has(fileName))
      pantryInputChanged = true
  }

  if (pantryInputChanged && lockFileFor('pantry', cwd, exists))
    managers.add('pantry')

  return Array.from(managers)
}

/** A project nested inside the repository with a lock file of its own. */
export interface NestedLockProject {
  /** Directory relative to the repository root, e.g. `bench/routing` */
  dir: string
  /** JS package manager that owns the lock file there */
  manager: PackageManagerType
  /** Lock file path relative to the repository root */
  lockFile: string
}

/**
 * Projects whose own lock file a manifest change requires regenerating.
 *
 * Workspace members share the root lock file, so they need nothing here. A
 * package.json that sits beside its OWN lock file (a benchmark, an example
 * app, a docs site) is a separate install: regenerating only the root left its
 * lock behind, and a frozen install of that directory failed CI
 * (stacksjs/stacks bench/routing).
 *
 * @param updatedFilePaths - Paths a change touches, relative to the root
 * @param cwd - Repository root
 */
export function nestedLockProjects(updatedFilePaths: string[], cwd: string = process.cwd(), exists: FileExists = existsSync): NestedLockProject[] {
  const projects = new Map<string, NestedLockProject>()
  for (const filePath of updatedFilePaths) {
    const clean = filePath.replace(/^\.\//, '')
    if (!clean.endsWith('/package.json'))
      continue
    const dir = clean.slice(0, clean.lastIndexOf('/'))
    if (projects.has(dir))
      continue
    const absolute = join(cwd, dir)
    const manager = JS_PACKAGE_MANAGERS.find(candidate => lockFileFor(candidate, absolute, exists))
    if (!manager)
      continue
    const lockFile = lockFileFor(manager, absolute, exists)
    if (lockFile)
      projects.set(dir, { dir, manager, lockFile: `${dir}/${lockFile}` })
  }
  return [...projects.values()]
}

/**
 * The lock file a manager writes in this project, or null when it has none.
 */
export function lockFileFor(packageManager: PackageManagerType, cwd: string, exists: FileExists = existsSync): string | null {
  const candidates: Record<PackageManagerType, string[]> = {
    bun: ['bun.lock', 'bun.lockb'],
    npm: ['package-lock.json'],
    yarn: ['yarn.lock'],
    pnpm: ['pnpm-lock.yaml'],
    composer: ['composer.lock'],
    pantry: ['pantry.lock'],
  }
  return candidates[packageManager].find(name => exists(join(cwd, name))) ?? null
}

/** What regenerating every affected lock file produced. */
export interface LockFilesResult {
  /** Lock files that were regenerated, relative to the project root */
  lockFiles: string[]
  /** One line per package manager that could not regenerate its lock file */
  failures: string[]
}

/**
 * Regenerate every lock file a set of manifest changes invalidates.
 *
 * Only lock files the project already has are touched. A project that commits
 * none has chosen that, and a dependency update is no place to add one.
 *
 * @param updatedFilePaths - Changed paths, relative to `root`, already written there
 * @param root - Project root; package managers write to it, so not a checkout
 * somebody is working in
 */
export async function regenerateLockFiles(updatedFilePaths: string[], root: string): Promise<LockFilesResult> {
  const lockFiles: string[] = []
  const failures: string[] = []
  const nested = nestedLockProjects(updatedFilePaths, root)
  const jobs = [
    ...detectRequiredPackageManagers(updatedFilePaths, root).map(manager => ({
      manager,
      dir: root,
      label: manager as string,
      lockFile: lockFileFor(manager, root),
    })),
    // Projects with a lock file of their own beside a changed manifest are
    // separate installs; the root install does not touch them.
    ...nested.map(project => ({
      manager: project.manager,
      dir: join(root, project.dir),
      label: `${project.dir} (${project.manager})`,
      lockFile: project.lockFile,
    })),
  ]

  // In order: pantry reconciles against the JS lock file regenerated before it.
  for (const job of jobs) {
    if (!job.lockFile)
      continue
    const result = await regenerateLockFile(job.manager, job.dir)
    if (result.success)
      lockFiles.push(job.lockFile)
    else
      failures.push(`${job.label}: ${result.message}`)
  }

  return { lockFiles, failures }
}

/**
 * Lock files a pull request should have regenerated but does not change.
 *
 * A pull request opened by an older release, or by a run whose regeneration
 * was skipped, carries manifests its lock files do not match. Its updates
 * still "match", so it was left alone and stayed red; this is the evidence
 * that it needs refreshing. Only lock files the project has are expected.
 *
 * @param changedPaths - Paths the pull request changes
 * @param cwd - Project root whose lock files decide what is expected
 */
export function missingLockFiles(changedPaths: string[], cwd: string = process.cwd(), exists: FileExists = existsSync): string[] {
  const changed = new Set(changedPaths.map(path => path.replace(/^\.\//, '')))
  const nested = nestedLockProjects(changedPaths, cwd, exists)
  const nestedDirs = new Set(nested.map(project => project.dir))
  // A manifest inside a nested project needs only that project's lock file.
  const rootPaths = changedPaths.filter(path => !nestedDirs.has(path.replace(/^\.\//, '').replace(/\/package\.json$/, '')))
  const rootLocks = detectRequiredPackageManagers(rootPaths, cwd, exists)
    .map(manager => lockFileFor(manager, cwd, exists))
  const nestedLocks = nested.map(project => project.lockFile)
  return [...rootLocks, ...nestedLocks]
    .filter((lockFile): lockFile is string => lockFile !== null && !changed.has(lockFile))
}

/**
 * Check if a lock file exists for a given package manager in the working directory
 */
export function hasLockFile(packageManager: PackageManagerType, cwd: string): boolean {
  return lockFileFor(packageManager, cwd) !== null
}
