import type { GitProvider } from '../git/provider'
import type { LockfilePackage } from '../services/lockfile-graph'
import type { BuddyConfig, Dependency } from '../types'
import type { Logger } from '../utils/logger'
import type { GateConfig, GateInput, GateResult } from './checks'
import { posix } from 'node:path'
import { adapterFor } from '../ecosystems'
import { checkEol, describeEol } from '../registry/eol'
import type { PackageFacts } from '../registry/package-facts'
import { PackageFactsService } from '../registry/package-facts'
import { parseUnifiedDiff } from '../review/diff'
import { packageJsonDependencies } from '../scanner/package-json'
import { LOCKFILES_BY_ECOSYSTEM, lockfileEcosystem, lockfileProblem, parseLockfile } from '../services/lockfile-graph'
import { advisoryKey, advisoryVersion, SecurityAdvisoryService, toOsvEcosystem } from '../services/security-advisories'
import { parseComposerJson } from '../utils/composer-parser'
import { AsyncMemo, mapWithConcurrency } from '../utils/concurrency'
import { isLocationRange } from '../utils/dependency-file-parser'
import { isDockerfile, parseDockerfile } from '../utils/dockerfile-parser'
import { isGitHubActionsFile, parseGitHubActionsFile } from '../utils/github-actions-parser'
import { formatError } from '../utils/errors'
import { isComposeFile } from '../utils/image-references'
import { getDefaultLogger } from '../utils/logger'
import { runGates } from './checks'

/** How many registry lookups run at once. */
const LOOKUP_CONCURRENCY = 8

/** Lockfiles that say which packages the project itself asked for. */
const RECORDS_DIRECT = new Set(['bun.lock', 'package-lock.json', 'pnpm-lock.yaml'])

/** One dependency the gate evaluates. */
type GateDependency = NonNullable<GateInput['dependencies']>[number]

/** A dependency a pull request brings in, before anything is looked up. */
export interface IntroducedDependency {
  name: string
  /** Exact version when a lockfile pins it, else the lowest the range admits */
  version: string
  /** OSV ecosystem, or null for one without package advisories */
  ecosystem: string | null
  kind: NonNullable<GateDependency['kind']>
  /** Whether a manifest names it, as opposed to another package pulling it in */
  isDirect: boolean
}

/** Where to read a pull request from. */
export interface PullRequestRefs {
  /** Commit under review */
  head: string
  /** Branch it merges into, or the commit it was started from */
  base: string
}

/** Inputs to {@link collectGateDependencies}. */
export interface CollectOptions extends PullRequestRefs {
  provider: GitProvider
  /** The pull request's unified diff */
  diff: string
  config: BuddyConfig
  policy: NonNullable<GateConfig['dependencyGate']>
  logger?: Logger
}

/**
 * Collect the dependencies a pull request introduces, with the facts the
 * dependency gate judges them on.
 *
 * Read from the pull request's files rather than from Buddy's manifest, so a
 * dependency someone adds by hand is held to the same policy as one Buddy
 * updates.
 *
 * Vulnerabilities and licenses are checked for every package the lockfile
 * gains. Deprecation is checked for direct dependencies only, because nobody
 * can act on a deprecated package that another package chose.
 *
 * @param options - Pull request, policy and configuration
 * @returns The dependencies, ready for `checkDependencies`
 * @throws When the pull request or the advisories could not be read. A package
 * whose registry gave no answer is returned as `unchecked` instead, so it does
 * not hide what is known about the others
 */
export async function collectGateDependencies(options: CollectOptions): Promise<GateDependency[]> {
  const logger = options.logger ?? getDefaultLogger()
  const { policy, provider, head } = options
  // Compared with where the pull request started: next to the branch as it is
  // now, an old pull request appears to add what was fixed there since.
  const base = await provider.getMergeBase?.(options.base, head)
    .catch(error => logger.warn(`⚠️ Could not find where the pull request started; comparing with ${options.base}: ${formatError(error)}`))
    ?? options.base
  const introduced = await introducedDependencies(provider, options.diff, { head, base })
  if (introduced.length === 0)
    return []

  const vulnerable = policy.blockVulnerable === false ? new Set<string>() : await findVulnerable(introduced, logger)
  const facts = new PackageFactsService(options.config)
  const needsLicense = Boolean(policy.licenseAllowlist?.length)

  return mapWithConcurrency(introduced, async (dependency): Promise<GateDependency> => {
    const { name, version, kind, ecosystem, isDirect } = dependency
    const described: GateDependency = { name, version, kind }

    if (kind === 'image') {
      const status = policy.blockEol === false ? null : await checkEol(name, version, { logger })
      const eol = describeEol(status)
      return status?.eol && eol ? { ...described, eol } : described
    }

    if (ecosystem && vulnerable.has(advisoryKey({ name, version, ecosystem })))
      described.vulnerable = true

    const needsDeprecation = policy.blockDeprecated !== false && isDirect
    if (kind !== 'package' || !ecosystem || !(needsLicense || needsDeprecation))
      return described

    let known: PackageFacts | null
    try {
      known = await facts.lookup({ name, version, ecosystem })
    }
    catch (error) {
      logger.warn(`⚠️ Could not look up ${name}@${version}: ${formatError(error)}`)
      return { ...described, unchecked: formatError(error) }
    }
    return {
      ...described,
      ...(known?.license ? { license: known.license } : {}),
      ...(needsDeprecation && known?.deprecated ? { deprecated: true } : {}),
    }
  }, LOOKUP_CONCURRENCY)
}

/**
 * Work out which dependency versions a pull request adds.
 *
 * A version already present on the base branch is not introduced, whichever
 * file it moved between.
 *
 * @param provider - Provider to read files through
 * @param diff - The pull request's unified diff
 * @param refs - Head and base to compare
 * @returns Each new version once
 */
export async function introducedDependencies(
  provider: GitProvider,
  diff: string,
  refs: PullRequestRefs,
): Promise<IntroducedDependency[]> {
  const contents = new AsyncMemo<string | null>()
  const read = (path: string, ref: string): Promise<string | null> =>
    contents.get(`${ref}:${path}`, () => provider.getFileContent(path, ref))

  const introduced = new Map<string, IntroducedDependency>()
  const add = (dependency: IntroducedDependency): void => {
    const key = `${dependency.kind}:${dependency.ecosystem}:${dependency.name}@${dependency.version}`
    const existing = introduced.get(key)
    introduced.set(key, existing ? { ...existing, isDirect: existing.isDirect || dependency.isDirect } : dependency)
  }

  for (const file of parseUnifiedDiff(diff).files) {
    if (file.status === 'deleted')
      continue

    const previous = file.previousPath ?? file.path
    const ecosystem = lockfileEcosystem(file.path)
    if (ecosystem) {
      const [head, base] = await Promise.all([
        lockedPackages(read, file.path, refs.head),
        lockedPackages(read, previous, refs.base),
      ])
      const recordsDirect = RECORDS_DIRECT.has(posix.basename(file.path))
      const existing = new Set(base.map(locked => `${locked.name}@${locked.version}`))
      for (const locked of head) {
        if (existing.has(`${locked.name}@${locked.version}`))
          continue
        add({
          name: locked.name,
          version: locked.version,
          ecosystem,
          kind: 'package',
          isDirect: recordsDirect && !locked.isTransitive,
        })
      }
      continue
    }

    const [head, base] = await Promise.all([
      declaredDependencies(file.path, await read(file.path, refs.head)),
      declaredDependencies(previous, await read(previous, refs.base)),
    ])
    const existing = new Set(base.map(declared => `${declared.name}@${declared.currentVersion}`))

    for (const declared of head) {
      if (existing.has(`${declared.name}@${declared.currentVersion}`))
        continue
      for (const dependency of await resolveDeclared(read, declared, refs.head))
        add(dependency)
    }
  }

  return [...introduced.values()]
}

type ReadFile = (path: string, ref: string) => Promise<string | null>

/** Dependencies a manifest declares, or none when it is not a manifest. */
async function declaredDependencies(path: string, content: string | null): Promise<Dependency[]> {
  if (content === null)
    return []

  const name = posix.basename(path)
  if (name === 'package.json')
    return packageJsonDependencies(content, path)
  if (name === 'composer.json')
    return (await parseComposerJson(path, content))?.dependencies ?? []
  if (isGitHubActionsFile(path))
    return (await parseGitHubActionsFile(path, content))?.dependencies ?? []
  if (isDockerfile(path) || isComposeFile(path))
    return (await parseDockerfile(path, content))?.dependencies ?? []

  const adapter = adapterFor(path)
  if (!adapter)
    return []

  return (await adapter.parse(path, content)).map(dependency => ({
    name: dependency.name,
    currentVersion: dependency.currentVersion,
    type: adapter.name as Dependency['type'],
    file: path,
  }))
}

/** Turn a declaration into the versions it brings in. */
async function resolveDeclared(read: ReadFile, declared: Dependency, ref: string): Promise<IntroducedDependency[]> {
  const { name, currentVersion, type } = declared

  if (type === 'docker-image')
    return [{ name, version: currentVersion, ecosystem: null, kind: 'image', isDirect: true }]

  // A peer range describes the consumer's install, and an engine is not a
  // package, so neither says what this repository would run.
  if (type === 'peerDependencies' || type === 'engines' || isLocationRange(currentVersion))
    return []

  const ecosystem = toOsvEcosystem(type)
  if (type === 'github-actions') {
    // Advisories are filed against versions, which a pinned commit carries in
    // its comment. OSV indexes `v4` as `4`.
    const version = advisoryVersion(declared.metadata?.pinnedVersion ?? currentVersion)
    return version ? [{ name, version, ecosystem, kind: 'action', isDirect: true }] : []
  }

  if (!ecosystem)
    return []

  const locked = await lockedVersions(read, declared, ecosystem, ref)
  const versions = locked.length > 0 ? locked : [advisoryVersion(currentVersion)].filter(Boolean)
  return versions.map(version => ({ name, version, ecosystem, kind: 'package', isDirect: true }))
}

/** Versions the nearest lockfile pins a declared dependency to. */
async function lockedVersions(
  read: ReadFile,
  declared: Dependency,
  ecosystem: string,
  ref: string,
): Promise<string[]> {
  for (const directory of ancestors(declared.file)) {
    const lockfiles = await Promise.all((LOCKFILES_BY_ECOSYSTEM[ecosystem] ?? [])
      .map(lockfile => lockedPackages(read, posix.join(directory, lockfile), ref, new Set([declared.name]))))
    const matches = lockfiles.flat().filter(locked => isSamePackage(locked.name, declared.name, ecosystem))
    if (matches.length === 0)
      continue

    // Several copies can be locked at once. The range says which are this
    // declaration's, for the ecosystems that write npm ranges.
    const satisfying = ecosystem === 'npm'
      ? matches.filter(locked => Bun.semver.satisfies(locked.version, declared.currentVersion))
      : []
    return [...new Set((satisfying.length > 0 ? satisfying : matches).map(locked => locked.version))]
  }

  return []
}

/** Packages a lockfile pins at a ref, empty when it does not exist there. */
async function lockedPackages(
  read: ReadFile,
  path: string,
  ref: string,
  directNames?: Set<string>,
): Promise<LockfilePackage[]> {
  const content = await read(path, ref)
  if (content === null)
    return []
  const problem = lockfileProblem(path, content)
  if (problem)
    throw new Error(`Could not read ${path} at ${ref}: ${problem}`)

  const goMod = lockfileEcosystem(path) === 'Go'
    ? await read(posix.join(posix.dirname(path), 'go.mod'), ref) ?? undefined
    : undefined

  return parseLockfile(path, content, { directNames, goMod })
}

/** The directory holding a file, then each one above it up to the root. */
function ancestors(file: string): string[] {
  const directories = [posix.dirname(file)]
  while (directories.at(-1) !== '.')
    directories.push(posix.dirname(directories.at(-1)!))
  return directories
}

/** Whether two spellings name one package. Python treats `-`, `_` and `.` alike. */
function isSamePackage(a: string, b: string, ecosystem: string): boolean {
  if (ecosystem !== 'PyPI')
    return a === b
  const normalized = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '-')
  return normalized(a) === normalized(b)
}

async function findVulnerable(dependencies: IntroducedDependency[], logger: Logger): Promise<Set<string>> {
  const queries = dependencies.flatMap(({ name, version, ecosystem }) => ecosystem ? [{ name, version, ecosystem }] : [])
  const advisories = await new SecurityAdvisoryService(logger).findAdvisories(queries, { strict: true })
  return new Set([...advisories].filter(([, found]) => found.length > 0).map(([key]) => key))
}

/**
 * Run the gates that need no AI provider.
 *
 * @param provider - Provider holding the pull request
 * @param input - The pull request's title, body and manifest
 * @param change - The commit, base branch and diff under evaluation
 * @param config - Configuration naming the gates to run
 * @param logger - Logger for lookup failures
 * @returns One result per configured gate
 */
export async function evaluateGates(
  provider: GitProvider,
  input: Omit<GateInput, 'dependencies'>,
  change: PullRequestRefs & { diff: string },
  config: BuddyConfig,
  logger: Logger = getDefaultLogger(),
): Promise<GateResult[]> {
  const { titleFormat, description, dependencyGate } = config.gates ?? {}
  const results = runGates(input, { titleFormat, description })
  if (!dependencyGate || dependencyGate.mode === 'off')
    return results

  try {
    const dependencies = await collectGateDependencies({ ...change, provider, config, policy: dependencyGate, logger })
    return [...results, ...runGates({ ...input, dependencies }, { dependencyGate })]
  }
  catch (error) {
    logger.warn(`⚠️ The dependency gate could not run: ${formatError(error)}`)
    return [...results, {
      name: 'dependency-gate',
      mode: dependencyGate.mode,
      // `neutral` is what callers read; `passed` keeps it from blocking.
      passed: true,
      neutral: true,
      summary: 'Dependencies could not be checked',
      detail: formatError(error),
    }]
  }
}
