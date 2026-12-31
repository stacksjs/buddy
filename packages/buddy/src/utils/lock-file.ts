import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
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
 * @param isYarnModern - Whether `yarn` is version 2 or later, whose `install`
 * rejects the flags of version 1
 */
export function getInstallCommand(
  packageManager: PackageManagerType,
  packages: string[] = [],
  isYarnModern = false,
): { command: string, args: string[] } {
  switch (packageManager) {
    case 'bun':
      return { command: 'bun', args: ['install', '--lockfile-only', '--ignore-scripts'] }
    case 'npm':
      return { command: 'npm', args: ['install', '--package-lock-only', '--ignore-scripts'] }
    case 'yarn':
      return { command: 'yarn', args: ['install', isYarnModern ? '--mode=update-lockfile' : '--ignore-scripts'] }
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
 * Whether a project uses Yarn 2 or later.
 *
 * @param cwd - Directory holding `yarn.lock`
 */
export function usesModernYarn(cwd: string): boolean {
  const read = (name: string): string => {
    try {
      return readFileSync(join(cwd, name), 'utf8')
    }
    catch {
      return ''
    }
  }
  // The lock file says which version wrote it. `packageManager` covers one that is empty.
  return /^__metadata:/m.test(read('yarn.lock'))
    || /"packageManager"\s*:\s*"yarn@(?:[2-9]|\d{2,})/.test(read('package.json'))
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
  const isYarnModern = packageManager === 'yarn' && usesModernYarn(cwd)
  const { command, args } = getInstallCommand(packageManager, packages, isYarnModern)
  const env = buildLockFileEnv(process.env, npmrcServiceTokens(cwd))
  if (isYarnModern) {
    // On CI, Yarn refuses to change the lock file unless told that it may.
    env.YARN_ENABLE_IMMUTABLE_INSTALLS = 'false'
    env.YARN_ENABLE_SCRIPTS = 'false'
  }

  getDefaultLogger().info(`🔄 Regenerating lock file with ${packageManager} (${command} ${args.join(' ')})...`)

  return new Promise<LockFileResult>((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: 'pipe',
      env,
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

/** A lock file, and the project it belongs to. */
export interface LockProject {
  /** Directory relative to the repository root, e.g. `bench/routing`; empty for the root */
  dir: string
  /** Package manager that owns the lock file there */
  manager: PackageManagerType
  /** Lock file path relative to the repository root */
  lockFile: string
}

/** What decides which lock file covers a manifest. The default is the disk. */
export interface LockFileSource {
  exists?: FileExists
  /** Content of a file, or null when there is none */
  read?: (path: string) => string | null
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  }
  catch {
    return null
  }
}

function normalizePath(path: string): string {
  return path.replace(/^\.\//, '')
}

/**
 * Manifests that can say whether a changed one is part of their workspace.
 *
 * @param manifest - Path of the changed manifest, relative to the repository root
 * @returns Paths that may or may not exist
 */
export function workspaceManifestsAbove(manifest: string): string[] {
  const directories = normalizePath(manifest).split('/').slice(0, -1)
  return directories.map((_, depth) => directories.slice(0, depth).join('/'))
    .flatMap(dir => ['package.json', ...PNPM_WORKSPACE_MANIFESTS].map(name => posix.join(dir, name)))
}

/** Globs of the workspace members a project declares, or null when its manifest cannot be read. */
function workspacePatterns(project: string, read: (path: string) => string | null): string[] | null {
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : []
  try {
    const pnpm = read(join(project, 'pnpm-workspace.yaml')) ?? read(join(project, 'pnpm-workspace.yml'))
    if (pnpm !== null)
      return strings((Bun.YAML.parse(pnpm) as { packages?: unknown } | null)?.packages)

    const content = read(join(project, 'package.json'))
    if (content === null)
      return null
    const manifest = JSON.parse(content) as Record<string, unknown>
    const { workspaces } = manifest
    // A local dependency is locked along with the project that uses it.
    const local = ['dependencies', 'devDependencies', 'optionalDependencies']
      .flatMap(field => Object.values(manifest[field] ?? {}))
      .flatMap(value => /^(?:file|link|portal):(.+)$/.exec(String(value))?.[1] ?? [])
    return [...strings(Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages), ...local]
  }
  catch {
    return null
  }
}

/** Whether the lock file of a project also covers a directory below it. */
function isWorkspaceMember(member: string, patterns: string[] | null): boolean {
  // Without a manifest to say otherwise, a lock file above is taken to cover it.
  if (!patterns)
    return true
  const matches = (pattern: string): boolean => new Bun.Glob(posix.normalize(pattern).replace(/\/+$/, '')).match(member)
  return patterns.some(pattern => !pattern.startsWith('!') && matches(pattern))
    && !patterns.some(pattern => pattern.startsWith('!') && matches(pattern.slice(1)))
}

/**
 * The lock files that record what one manifest declares.
 *
 * For JavaScript that is the nearest project at or above it which the manifest
 * is part of: a workspace has one lock file at its own root. A lock file above
 * a package outside the workspace knows nothing of it, and waiting for it to
 * change would refresh the same pull request forever.
 */
function lockProjectsOf(manifest: string, cwd: string, source: LockFileSource): LockProject[] {
  const exists = source.exists ?? existsSync
  const read = source.read ?? readOrNull
  const [name = '', ...parents] = normalizePath(manifest).split('/').reverse()
  const own = parents.toReversed().join('/')
  const at = (dir: string, manager: PackageManagerType): LockProject[] => {
    const lockFile = lockFileFor(manager, join(cwd, dir), exists)
    return lockFile ? [{ dir, manager, lockFile: dir ? `${dir}/${lockFile}` : lockFile }] : []
  }

  // Neither has workspaces: a lock file further up is another project's.
  if (name === 'composer.json')
    return at(own, 'composer')
  if (PANTRY_MANIFESTS.has(name))
    return at(own, 'pantry')
  if (name !== 'package.json' && !PNPM_WORKSPACE_MANIFESTS.has(name))
    return []

  const managers = name === 'package.json' ? JS_PACKAGE_MANAGERS : ['pnpm'] as const
  for (; ; parents.shift()) {
    const dir = parents.toReversed().join('/')
    const javascript = managers.flatMap(manager => at(dir, manager)).slice(0, 1)
    const locks = [...javascript, ...at(dir, 'pantry')]
    if (locks.length > 0 && (dir === own || isWorkspaceMember(posix.relative(dir, own), workspacePatterns(join(cwd, dir), read))))
      return locks
    if (parents.length === 0)
      return []
  }
}

/**
 * The lock files a set of manifest changes requires regenerating.
 *
 * Only ones the repository already has: a project that commits none has chosen
 * that, and a dependency update is no place to add one.
 *
 * @param updatedFilePaths - Paths a change touches, relative to the root
 * @param cwd - Repository root
 * @param source - Where to look files up, the disk by default
 * @returns Each lock file once, Pantry's last: it reconciles against the JavaScript one beside it
 */
export function requiredLockFiles(updatedFilePaths: string[], cwd: string = process.cwd(), source: LockFileSource = {}): LockProject[] {
  const projects = updatedFilePaths.flatMap(path => lockProjectsOf(path, cwd, source))
  const unique = [...new Map(projects.map(project => [project.lockFile, project])).values()]
  return [...unique.filter(({ manager }) => manager !== 'pantry'), ...unique.filter(({ manager }) => manager === 'pantry')]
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

  // In order: pantry reconciles against the JS lock file regenerated before it.
  for (const { manager, dir, lockFile } of requiredLockFiles(updatedFilePaths, root)) {
    const result = await regenerateLockFile(manager, join(root, dir))
    if (result.success)
      lockFiles.push(lockFile)
    else
      failures.push(`${dir ? `${dir} (${manager})` : manager}: ${result.message}`)
  }

  return { lockFiles, failures }
}

/**
 * Lock files a pull request should have regenerated but does not change.
 *
 * A pull request opened by an older release, or by a run whose regeneration
 * was skipped, carries manifests its lock files do not match. Its updates
 * still "match", so it was left alone and stayed red; this is the first sign
 * that it needs refreshing. Only lock files the project has are expected.
 *
 * Judged by path alone, so a lock file may be named that the changes do not
 * alter. `outdatedLockFiles` tells the two apart.
 *
 * @param changedPaths - Paths the pull request changes
 * @param cwd - Project root whose lock files decide what is expected
 * @param source - Where to look files up, the disk by default
 */
export function missingLockFiles(changedPaths: string[], cwd: string = process.cwd(), source: LockFileSource = {}): string[] {
  const changed = new Set(changedPaths.map(normalizePath))
  return requiredLockFiles(changedPaths, cwd, source)
    .map(({ lockFile }) => lockFile)
    .filter(lockFile => !changed.has(lockFile))
}

/**
 * Check if a lock file exists for a given package manager in the working directory
 */
export function hasLockFile(packageManager: PackageManagerType, cwd: string): boolean {
  return lockFileFor(packageManager, cwd) !== null
}
