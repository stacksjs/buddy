import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { parseGoMod } from '../ecosystems/go'
import { normalizeName } from '../ecosystems/python-index'
import { createPathMatcher } from '../utils/globs'

const IGNORED_DIRS = new Set([
  'node_modules',
  'pantry',
  '.git',
  'dist',
  'build',
  '.cache',
  '.next',
  '.nuxt',
  '.stx',
  'coverage',
  'vendor',
  '.turbo',
  'target',
])

const LOCKFILE_NAMES = new Set([
  'bun.lock',
  'bun.lockb',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'pantry.lock',
  'composer.lock',
  'Cargo.lock',
  'go.sum',
  'uv.lock',
  'poetry.lock',
  'Pipfile.lock',
  'Gemfile.lock',
])

function isIgnoredRelativePath(relDir: string): boolean {
  const normalized = relDir.replace(/\\/g, '/')
  return normalized === 'storage/framework/runtime'
    || normalized.startsWith('storage/framework/runtime/')
    || normalized === 'storage/framework/stx'
    || normalized.startsWith('storage/framework/stx/')
    || normalized === 'storage/framework/desktop'
    || normalized.startsWith('storage/framework/desktop/')
    || normalized === 'storage/framework/cache'
    || normalized.startsWith('storage/framework/cache/')
    || normalized === 'storage/logs'
    || normalized.startsWith('storage/logs/')
}

/**
 * Discover lockfile paths across the repository root and nested subprojects
 * (e.g. `bench/routing/bun.lock`) in a single fast directory walk.
 */
function discoverLockfiles(rootDir: string, maxDepth = 5): string[] {
  const found: string[] = []

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth)
      return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink())
        continue
      const fullPath = join(dir, entry.name)
      const relPath = relative(rootDir, fullPath).replace(/\\/g, '/')

      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || isIgnoredRelativePath(relPath))
          continue
        walk(fullPath, depth + 1)
      }
      else if (entry.isFile() && LOCKFILE_NAMES.has(entry.name)) {
        found.push(relPath)
      }
    }
  }

  walk(rootDir, 0)
  found.sort()
  return found
}

/**
 * A resolved package version extracted from a lockfile, together with whether
 * it is direct or transitive and the shortest dependency chain reaching it.
 */
export interface LockfilePackage {
  name: string
  version: string
  ecosystem: string
  file: string
  isTransitive: boolean
  /** Shortest chain from a direct manifest dependency to this package (empty for direct deps). */
  dependencyPath: string[]
}

export interface LockfileScanResult {
  lockfiles: string[]
  packages: LockfilePackage[]
  /** Lockfiles whose packages could not be read, each with the reason */
  unreadable: Array<{ file: string, reason: string }>
}

/**
 * Strip single-line/multi-line comments and trailing commas from JSONC text
 * (such as `bun.lock`) while preserving string literals intact.
 */
export function parseJsonc<T = unknown>(raw: string): T {
  let out = ''
  let inString = false
  let escaped = false
  let i = 0

  while (i < raw.length) {
    const ch = raw[i]
    const next = raw[i + 1]

    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      }
      else if (ch === '\\') {
        escaped = true
      }
      else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2
      while (i < raw.length && raw[i] !== '\n')
        i++
      continue
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/'))
        i++
      i += 2
      continue
    }

    out += ch
    i++
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = ''
  inString = false
  escaped = false
  for (let j = 0; j < out.length; j++) {
    const ch = out[j]
    if (inString) {
      cleaned += ch
      if (escaped)
        escaped = false
      else if (ch === '\\')
        escaped = true
      else if (ch === '"')
        inString = false
      continue
    }

    if (ch === '"') {
      inString = true
      cleaned += ch
      continue
    }

    if (ch === ',') {
      let k = j + 1
      while (k < out.length && /\s/.test(out[k]))
        k++
      if (out[k] === '}' || out[k] === ']')
        continue
    }

    cleaned += ch
  }

  return JSON.parse(cleaned) as T
}

/** Split an npm resolution specifier like `@scope/pkg@1.2.3` or `hono@4.13.23` into name + version. */
export function splitNpmSpec(spec: string): { name: string, version: string } | null {
  const trimmed = spec.trim()
  if (!trimmed)
    return null
  const atIndex = trimmed.lastIndexOf('@')
  if (atIndex <= 0)
    return null
  const name = trimmed.slice(0, atIndex)
  const rawVersion = trimmed.slice(atIndex + 1)
  if (/^(?:workspace:|file:|link:|portal:|patch:|git\+|https?:|github:)/i.test(rawVersion))
    return null
  const version = rawVersion.replace(/^v(?=\d)/i, '')
  if (!name || !/^\d+\.\d+/.test(version))
    return null
  return { name, version }
}

interface BunLockJson {
  workspaces?: Record<string, {
    name?: string
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }>
  packages?: Record<string, unknown[]>
}

/**
 * Parse a `bun.lock` file and compute direct vs. transitive provenance plus
 * shortest dependency chains via BFS from workspace direct dependencies.
 */
export function parseBunLock(content: string, file = 'bun.lock'): LockfilePackage[] {
  let parsed: BunLockJson
  try {
    parsed = parseJsonc<BunLockJson>(content)
  }
  catch {
    return []
  }

  // Bun keeps a member's own copy of a package under the member's name.
  const directKeys = new Set<string>()
  for (const { name: member, ...workspace } of Object.values(parsed.workspaces ?? {})) {
    for (const name of namesIn(workspace.dependencies, workspace.devDependencies, workspace.peerDependencies, workspace.optionalDependencies)) {
      const own = `${member}/${name}`
      directKeys.add(member && parsed.packages?.[own] ? own : name)
    }
  }

  const nodes = new Map<string, LockedNode>()
  const keysByName = new Map<string, string[]>()
  const wanted = new Map<string, string[]>()
  for (const [key, entry] of Object.entries(parsed.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string')
      continue
    const spec = splitNpmSpec(entry[0])
    // Where the details are depends on what kind of package it is.
    const meta = (entry.find(part => part && typeof part === 'object') ?? {}) as Record<string, unknown>
    const [, name = key, source = ''] = /^(@?[^@]+)@(.*)$/.exec(entry[0]) ?? []
    nodes.set(key, spec ? { ...spec, dependsOn: [] } : { name, version: source, dependsOn: [], isUnpublished: true })
    keysByName.set(name, [...keysByName.get(name) ?? [], key])
    wanted.set(key, namesIn(meta.dependencies, meta.optionalDependencies, meta.peerDependencies))
  }

  for (const [key, names] of wanted) {
    nodes.get(key)!.dependsOn = names.flatMap((name) => {
      const nested = `${key}/${name}`
      return nodes.has(nested) ? [nested] : nodes.has(name) ? [name] : keysByName.get(name) ?? []
    })
  }

  return packagesOf(nodes, directKeys, file)
}

/** A resolved package in a lockfile, and which entries it depends on. */
interface LockedNode {
  name: string
  version: string
  /** Keys of the entries its dependencies resolved to */
  dependsOn: string[]
  /** From Git, a file or the project itself, so there is nothing to look up */
  isUnpublished?: boolean
}

/**
 * List the packages of an npm lockfile, with the shortest way to each.
 *
 * @param nodes - Every entry, by its key
 * @param direct - Keys of what the project itself asks for; null when unknown
 * @param file - Lockfile path to record
 */
function packagesOf(nodes: Map<string, LockedNode>, direct: Set<string> | null, file: string): LockfilePackage[] {
  const chains = new Map<string, string[]>()
  const labelOf = ({ name, version }: LockedNode): string => `${name}@${version}`
  const queue = [...direct ?? []].filter(key => nodes.has(key))
  for (const key of queue)
    chains.set(key, [labelOf(nodes.get(key)!)])

  for (const key of queue) {
    for (const target of nodes.get(key)!.dependsOn) {
      const node = nodes.get(target)
      if (!node || chains.has(target))
        continue
      chains.set(target, [...chains.get(key)!, labelOf(node)])
      queue.push(target)
    }
  }

  // One version may be installed in several places; the best known way wins.
  const packages = new Map<string, LockfilePackage>()
  const rank = ({ isTransitive, dependencyPath }: LockfilePackage): number =>
    !isTransitive ? 0 : dependencyPath.length || Number.POSITIVE_INFINITY
  for (const [key, node] of nodes) {
    if (node.isUnpublished)
      continue
    const isTransitive = direct !== null && !direct.has(key)
    const found: LockfilePackage = {
      name: node.name,
      version: node.version,
      ecosystem: 'npm',
      file,
      isTransitive,
      dependencyPath: isTransitive ? chains.get(key) ?? [] : [],
    }
    const known = packages.get(labelOf(node))
    if (!known || rank(found) < rank(known))
      packages.set(labelOf(node), found)
  }
  return [...packages.values()]
}

/** Every name in a set of dependency tables. */
function namesIn(...tables: unknown[]): string[] {
  return tables.flatMap(table => table && typeof table === 'object' ? Object.keys(table) : [])
}

interface NpmLockEntry {
  name?: string
  version?: string
  dependencies?: Record<string, unknown>
  devDependencies?: Record<string, unknown>
  optionalDependencies?: Record<string, unknown>
  peerDependencies?: Record<string, unknown>
  /** Version 1's name for what an entry depends on */
  requires?: Record<string, string> | boolean
}

/**
 * Parse npm `package-lock.json` (lockfileVersion 2/3 `packages` map or v1 `dependencies`).
 *
 * @param content - The lockfile
 * @param file - Path to record
 * @param directNames - What the project declares, which version 1 does not say
 */
export function parsePackageLock(content: string, file = 'package-lock.json', directNames: ReadonlySet<string> = new Set()): LockfilePackage[] {
  let parsed: { packages?: Record<string, NpmLockEntry>, dependencies?: Record<string, NpmLockEntry> }
  try {
    parsed = JSON.parse(content)
  }
  catch {
    return []
  }

  if (parsed.packages && typeof parsed.packages === 'object')
    return parsePackageLockPaths(parsed.packages, file)
  return parsePackageLockTree(parsed.dependencies ?? {}, file, directNames)
}

/** Version 2 and 3: every directory of the installed tree, by path. */
function parsePackageLockPaths(entries: Record<string, NpmLockEntry>, file: string): LockfilePackage[] {
  const nodes = new Map<string, LockedNode>()
  const pathByName = new Map<string, string>()
  const isMember = (path: string): boolean => !path.includes('node_modules/')

  for (const [path, entry] of Object.entries(entries)) {
    if (isMember(path) || typeof entry?.version !== 'string')
      continue
    const name = entry.name || path.split('node_modules/').at(-1)!.replace(/\/$/, '')
    if (!name)
      continue
    nodes.set(path, { name, version: entry.version, dependsOn: [] })
    pathByName.set(name, pathByName.get(name) ?? path)
  }

  // Node looks next to a package first, and then in every directory above it.
  const resolve = (from: string, name: string): string | undefined => {
    for (let directory = from; directory; directory = directory.slice(0, Math.max(0, directory.lastIndexOf('/')))) {
      const path = `${directory}/node_modules/${name}`
      if (nodes.has(path))
        return path
    }
    return nodes.has(`node_modules/${name}`) ? `node_modules/${name}` : pathByName.get(name)
  }

  const direct = new Set<string>()
  for (const [path, entry] of Object.entries(entries)) {
    const names = namesIn(entry?.dependencies, entry?.optionalDependencies, entry?.peerDependencies, isMember(path) ? entry?.devDependencies : undefined)
    const targets = names.map(name => resolve(path.replace(/\/$/, ''), name)).filter(target => target !== undefined)
    if (isMember(path))
      targets.forEach(target => direct.add(target))
    else if (nodes.has(path))
      nodes.get(path)!.dependsOn = targets
  }

  return packagesOf(nodes, direct, file)
}

/** Version 1: packages inside the packages they are installed under. */
function parsePackageLockTree(tree: Record<string, NpmLockEntry>, file: string, directNames: ReadonlySet<string>): LockfilePackage[] {
  const nodes = new Map<string, LockedNode>()
  const required = new Set<string>()

  const walk = (entries: Record<string, NpmLockEntry>, scopes: Array<{ prefix: string, entries: Record<string, NpmLockEntry> }>): void => {
    const prefix = scopes[0]!.prefix
    for (const [name, entry] of Object.entries(entries)) {
      const key = `${prefix}/${name}`
      const nested = entry?.dependencies as Record<string, NpmLockEntry> | undefined
      const inside = nested ? [{ prefix: key, entries: nested }, ...scopes] : scopes
      const dependsOn = namesIn(entry?.requires).flatMap((wanted) => {
        const scope = inside.find(({ entries }) => Object.hasOwn(entries, wanted))
        return scope ? [`${scope.prefix}/${wanted}`] : []
      })
      dependsOn.forEach(target => required.add(target))

      // `npm:other@1.0.0` is another package, and a git or file one is on no registry.
      const spec = typeof entry?.version === 'string'
        ? entry.version.startsWith('npm:') ? splitNpmSpec(entry.version.slice(4)) : { name, version: entry.version }
        : null
      if (spec)
        nodes.set(key, { ...spec, dependsOn, isUnpublished: !/^\d/.test(spec.version) })
      if (nested)
        walk(nested, inside)
    }
  }
  walk(tree, [{ prefix: '', entries: tree }])

  const isDirect = (key: string): boolean => directNames.size > 0 ? directNames.has(key.slice(1)) : !required.has(key)
  const direct = Object.keys(tree).map(name => `/${name}`).filter(isDirect)
  return packagesOf(nodes, new Set(direct), file)
}

interface PnpmProject {
  dependencies?: Record<string, PnpmReference>
  devDependencies?: Record<string, PnpmReference>
  optionalDependencies?: Record<string, PnpmReference>
  packageManagerDependencies?: Record<string, PnpmReference>
}

/** What a dependency resolved to: the version, or an object with it. */
type PnpmReference = string | number | { version?: string | number }

interface PnpmLock extends PnpmProject {
  importers?: Record<string, PnpmProject>
  packages?: Record<string, PnpmProject | null>
  /** Since version 9, what each package depends on */
  snapshots?: Record<string, PnpmProject | null>
}

/**
 * Parse `pnpm-lock.yaml` resolved packages (v6 and v9 formats).
 */
export function parsePnpmLock(content: string, file = 'pnpm-lock.yaml'): LockfilePackage[] {
  let documents: PnpmLock[]
  try {
    // Newer versions put the package manager itself in a document of its own.
    documents = [Bun.YAML.parse(content) as PnpmLock | PnpmLock[] | null ?? []].flat()
  }
  catch {
    return []
  }

  // `/a@1.0.0(react@18.2.0)`: the slash is older, the peers tell copies apart.
  const keyOf = (path: string): string => path.replace(/^\//, '')
  const targetsOf = (project: PnpmProject | null | undefined): string[] =>
    [project?.dependencies, project?.devDependencies, project?.optionalDependencies, project?.packageManagerDependencies]
      .flatMap(table => Object.entries(table ?? {}))
      .map(([name, reference]) => {
        const version = String(typeof reference === 'object' ? reference?.version : reference)
        // An alias names the other package along with its version.
        return /^\/|^@?[^@(:]+@/.test(version) ? keyOf(version) : `${name}@${version}`
      })

  const nodes = new Map<string, LockedNode>()
  for (const [path, entry] of documents.flatMap(({ packages, snapshots }) => [...Object.entries(packages ?? {}), ...Object.entries(snapshots ?? {})])) {
    const spec = splitNpmSpec(keyOf(path).replace(/\(.*$/, ''))
    if (spec)
      nodes.set(keyOf(path), { name: spec.name, version: spec.version.replace(/_.*/, ''), dependsOn: targetsOf(entry) })
  }

  const direct = new Set(documents.flatMap(document => [document, ...Object.values(document.importers ?? {})]).flatMap(targetsOf))
  // `packages` lists each version once, without the peers in its key.
  for (const key of [...direct])
    direct.add(key.replace(/\(.*$/, ''))
  return packagesOf(nodes, direct, file)
}

/** One entry of a `yarn.lock`. */
interface YarnEntry {
  /** What it answers to, such as `react@^18.0.0` */
  specs: string[]
  version: string
  /** What it depends on, in the same form */
  wants: string[]
}

function yarnEntries(content: string): YarnEntry[] {
  const unquote = (text: string): string => text.trim().replace(/^["']|["']$/g, '')
  const entries: YarnEntry[] = []
  let isInDependencies = false

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#'))
      continue
    if (!line.startsWith(' ')) {
      if (line.endsWith(':'))
        entries.push({ specs: unquote(line.slice(0, -1)).split(/["']?,\s*["']?/), version: '', wants: [] })
      continue
    }

    const entry = entries.at(-1)
    if (!entry)
      continue
    const field = /^ {2}(\S+?):?(?:\s+(.*))?$/.exec(line)
    if (field) {
      isInDependencies = /^(?:optionalD|d)ependencies$/.test(field[1]!)
      if (field[1] === 'version')
        entry.version = unquote(field[2] ?? '')
    }
    else if (isInDependencies) {
      const wanted = /^ {4}["']?(@?[^"'\s:@]+)["']?:?\s+(.+)$/.exec(line)
      if (wanted)
        entry.wants.push(`${wanted[1]}@${unquote(wanted[2]!)}`)
    }
  }
  return entries
}

/**
 * Parse `yarn.lock` (v1 classic and Berry formats).
 *
 * @param content - The lockfile
 * @param file - Path to record
 * @param directNames - What the project declares, which version 1 does not say
 */
export function parseYarnLock(content: string, file = 'yarn.lock', directNames: ReadonlySet<string> = new Set()): LockfilePackage[] {
  const entries = yarnEntries(content)
  const bySpec = new Map(entries.flatMap(entry => entry.specs.map((spec): [string, YarnEntry] => [spec, entry])))
  const isMember = ({ specs }: YarnEntry): boolean => specs.some(spec => spec.includes('@workspace:'))
  const nameOf = (spec: string): string => {
    const [, name = '', range = ''] = /^(@?[^@]+)@(.*)$/.exec(spec) ?? []
    return /^npm:(@?[^@]+)@/.exec(range)?.[1] ?? name
  }

  const nodes = new Map<string, LockedNode>()
  const keysOf = new Map<YarnEntry, string[]>()
  for (const entry of entries) {
    if (isMember(entry) || !/^\d/.test(entry.version))
      continue
    const names = [...new Set(entry.specs.map(nameOf).filter(Boolean))]
    keysOf.set(entry, names.map(name => `${name}@${entry.version}`))
    for (const name of names)
      nodes.set(`${name}@${entry.version}`, { name, version: entry.version, dependsOn: [] })
  }

  // Berry leaves the protocol out of some ranges and writes it in others.
  const resolve = (spec: string): string[] => {
    const entry = bySpec.get(spec) ?? bySpec.get(spec.replace(/^(@?[^@]+)@/, '$1@npm:'))
    return entry ? keysOf.get(entry) ?? [] : []
  }
  for (const [entry, keys] of keysOf) {
    for (const key of keys)
      nodes.get(key)!.dependsOn = entry.wants.flatMap(resolve)
  }

  const members = entries.filter(isMember)
  if (members.length > 0)
    return packagesOf(nodes, new Set(members.flatMap(({ wants }) => wants.flatMap(resolve))), file)
  const direct = [...keysOf].flatMap(([{ specs }, keys]) => specs.some(spec => directNames.has(/^(@?[^@]+)@/.exec(spec)?.[1] ?? '')) ? keys : [])
  return packagesOf(nodes, directNames.size > 0 ? new Set(direct) : null, file)
}

/**
 * Compute shortest dependency paths from `directNames` using an adjacency map
 * of `packageName -> childPackageNames`.
 */
function buildShortestPaths(
  directNames: Set<string>,
  edges: Map<string, Set<string>>,
): Map<string, string[]> {
  const paths = new Map<string, string[]>()
  const queue: string[] = []
  for (const name of directNames) {
    paths.set(name, [name])
    queue.push(name)
  }

  let head = 0
  while (head < queue.length) {
    const current = queue[head++]
    const currentPath = paths.get(current)!
    const children = edges.get(current)
    if (!children)
      continue
    for (const child of children) {
      if (!paths.has(child)) {
        paths.set(child, [...currentPath, child])
        queue.push(child)
      }
    }
  }
  return paths
}

/**
 * Parse PHP `composer.lock` resolved packages with transitive graph paths.
 */
export function parseComposerLock(
  content: string,
  file = 'composer.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  let parsed: {
    packages?: Array<{ name?: string, version?: string, require?: Record<string, string> }>
    'packages-dev'?: Array<{ name?: string, version?: string, require?: Record<string, string> }>
  }
  try {
    parsed = JSON.parse(content)
  }
  catch {
    return []
  }

  const all = [...(parsed.packages ?? []), ...(parsed['packages-dev'] ?? [])]
  const edges = new Map<string, Set<string>>()
  for (const pkg of all) {
    if (!pkg.name || !pkg.require)
      continue
    const set = edges.get(pkg.name) ?? new Set<string>()
    for (const req of Object.keys(pkg.require)) {
      if (req.includes('/'))
        set.add(req)
    }
    edges.set(pkg.name, set)
  }
  const paths = directNames.size > 0 ? buildShortestPaths(directNames, edges) : new Map<string, string[]>()

  const dedup = new Map<string, LockfilePackage>()
  for (const pkg of all) {
    if (!pkg.name || !pkg.version)
      continue
    const version = pkg.version.replace(/^v/i, '')
    if (!/^\d/.test(version))
      continue
    const id = `${pkg.name}@${version}`
    if (!dedup.has(id)) {
      const isTransitive = directNames.size > 0 ? !directNames.has(pkg.name) : false
      dedup.set(id, {
        name: pkg.name,
        version,
        ecosystem: 'Packagist',
        file,
        isTransitive,
        dependencyPath: isTransitive ? (paths.get(pkg.name) ?? []) : [],
      })
    }
  }

  return [...dedup.values()]
}

/**
 * Parse Rust `Cargo.lock` resolved crates with transitive graph paths.
 */
export function parseCargoLock(
  content: string,
  file = 'Cargo.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  const blocks = content.split('[[package]]').slice(1)
  const edges = new Map<string, Set<string>>()
  const entries: Array<{ name: string, version: string }> = []

  const hasAnySource = blocks.some(block => /^\s*source\s*=\s*\u0022/m.test(block))
  const effectiveDirect = new Set<string>(directNames)
  for (const block of blocks) {
    const nameMatch = block.match(/^\s*name\s*=\s*\u0022([^\u0022]+)\u0022/m)
    const versionMatch = block.match(/^\s*version\s*=\s*\u0022([^\u0022]+)\u0022/m)
    if (!nameMatch || !versionMatch)
      continue
    const name = nameMatch[1]
    const version = versionMatch[1]
    const isLocalWorkspaceCrate = hasAnySource && !/^\s*source\s*=\s*\u0022/m.test(block)

    const depsMatch = block.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m)
    if (depsMatch) {
      const set = edges.get(name) ?? new Set<string>()
      for (const depMatch of depsMatch[1].matchAll(/\u0022([^\u0022]+)\u0022/g)) {
        const depName = depMatch[1].split(/\s+/)[0]
        if (depName) {
          set.add(depName)
          if (isLocalWorkspaceCrate)
            effectiveDirect.add(depName)
        }
      }
      edges.set(name, set)
    }

    // Local workspace crates have no `source = "..."` field in Cargo.lock; skip
    // emitting them so they don't collide with public crates.io packages.
    if (isLocalWorkspaceCrate)
      continue

    entries.push({ name, version })
  }

  const paths = effectiveDirect.size > 0 ? buildShortestPaths(effectiveDirect, edges) : new Map<string, string[]>()
  const dedup = new Map<string, LockfilePackage>()
  for (const { name, version } of entries) {
    const id = `${name}@${version}`
    if (!dedup.has(id)) {
      const isTransitive = effectiveDirect.size > 0 ? !effectiveDirect.has(name) : false
      dedup.set(id, {
        name,
        version,
        ecosystem: 'crates.io',
        file,
        isTransitive,
        dependencyPath: isTransitive ? (paths.get(name) ?? []) : [],
      })
    }
  }

  return [...dedup.values()]
}

/**
 * Parse Go `go.sum` resolved modules.
 *
 * When sibling `go.mod` content is supplied, only modules actively required by
 * `go.mod` are kept (avoiding false positives from historical `go.sum` entries),
 * `// indirect` requirements are accurately marked transitive, and a replaced
 * module is listed as what replaces it.
 */
export function parseGoSum(
  content: string,
  file = 'go.sum',
  goModContent?: string,
): LockfilePackage[] {
  const required = parseGoMod(goModContent ?? '')
  if (required.length > 0) {
    // A replacement is what gets built, and one in a directory was never published.
    return required.flatMap((requirement): LockfilePackage[] => {
      const { name, version } = requirement.replacedBy ?? requirement
      const plain = version?.replace(/^v/, '').replace(/\+incompatible$/, '')
      return plain
        ? [{ name, version: plain, ecosystem: 'Go', file, isTransitive: requirement.isIndirect, dependencyPath: [] }]
        : []
    })
  }

  const dedup = new Map<string, LockfilePackage>()
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line)
      continue
    const parts = line.split(/\s+/)
    if (parts.length < 2)
      continue
    const name = parts[0]
    const version = parts[1].replace(/\/go\.mod$/, '').replace(/^v/, '').replace(/\+incompatible$/, '')
    if (!name || !/^\d/.test(version))
      continue
    const id = `${name}@${version}`
    if (!dedup.has(id)) {
      dedup.set(id, {
        name,
        version,
        ecosystem: 'Go',
        file,
        isTransitive: false,
        dependencyPath: [],
      })
    }
  }

  return [...dedup.values()]
}

type PythonLockDependencies = Array<{ name: string }> | Record<string, unknown>

/** A `[[package]]` of a `uv.lock` or `poetry.lock`. */
interface PythonLockPackage {
  'name'?: string
  'version'?: string
  'source'?: { type?: string } & Record<string, unknown>
  'dependencies'?: PythonLockDependencies
  'optional-dependencies'?: Record<string, PythonLockDependencies>
  'dev-dependencies'?: Record<string, PythonLockDependencies>
}

/**
 * Parse Python `uv.lock` or `poetry.lock` (`[[package]]` TOML blocks) with graph paths.
 */
export function parsePythonTomlLock(
  content: string,
  file = 'uv.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  let locked: PythonLockPackage[]
  try {
    locked = (Bun.TOML.parse(content) as { package?: PythonLockPackage[] }).package ?? []
  }
  catch {
    return []
  }

  const edges = new Map<string, Set<string>>()
  const entries: Array<{ name: string, version: string }> = []
  const normalizedDirect = new Set([...directNames].map(normalizeName))
  // uv lists dependencies, Poetry has a table of them.
  const namesOf = (dependencies: PythonLockDependencies | undefined): string[] =>
    (Array.isArray(dependencies) ? dependencies.map(({ name }) => name) : Object.keys(dependencies ?? {})).map(normalizeName)

  for (const { name, version, source = {}, dependencies, ...extra } of locked) {
    if (!name)
      continue
    const needs = [
      dependencies,
      ...Object.values(extra['optional-dependencies'] ?? {}),
      ...Object.values(extra['dev-dependencies'] ?? {}),
    ].flatMap(namesOf)
    const norm = normalizeName(name)
    edges.set(norm, new Set([...edges.get(norm) ?? [], ...needs]))

    const isLocal = ['virtual', 'editable', 'directory', 'path'].some(kind => kind in source) || ['directory', 'file'].includes(source.type ?? '')
    // Only uv lists the project itself, and any member of its workspace.
    if ('virtual' in source || 'editable' in source)
      needs.forEach(need => normalizedDirect.add(need))
    if (!isLocal && version)
      entries.push({ name, version })
  }

  const paths = normalizedDirect.size > 0 ? buildShortestPaths(normalizedDirect, edges) : new Map<string, string[]>()
  const dedup = new Map<string, LockfilePackage>()
  for (const { name, version } of entries) {
    const id = `${name}@${version}`
    if (!dedup.has(id)) {
      const norm = normalizeName(name)
      const isTransitive = normalizedDirect.size > 0 ? !normalizedDirect.has(norm) : false
      dedup.set(id, {
        name,
        version,
        ecosystem: 'PyPI',
        file,
        isTransitive,
        dependencyPath: isTransitive ? (paths.get(norm) ?? []) : [],
      })
    }
  }
  return [...dedup.values()]
}

/**
 * Parse Python `Pipfile.lock` JSON resolved packages.
 */
export function parsePipfileLock(
  content: string,
  file = 'Pipfile.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  let parsed: { default?: Record<string, { version?: string }>, develop?: Record<string, { version?: string }> }
  try {
    parsed = JSON.parse(content)
  }
  catch {
    return []
  }

  const normalizedDirect = new Set([...directNames].map(normalizeName))
  const dedup = new Map<string, LockfilePackage>()
  for (const section of [parsed.default ?? {}, parsed.develop ?? {}]) {
    for (const [name, meta] of Object.entries(section)) {
      const version = meta?.version?.replace(/^==\s*/, '').trim()
      if (!version)
        continue
      const id = `${name}@${version}`
      if (!dedup.has(id)) {
        const norm = normalizeName(name)
        const isTransitive = normalizedDirect.size > 0 ? !normalizedDirect.has(norm) : false
        dedup.set(id, {
          name,
          version,
          ecosystem: 'PyPI',
          file,
          isTransitive,
          dependencyPath: [],
        })
      }
    }
  }
  return [...dedup.values()]
}

/**
 * Parse Ruby `Gemfile.lock` resolved gems with transitive dependency chains.
 */
export function parseGemfileLock(
  content: string,
  file = 'Gemfile.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  const lines = content.split('\n')
  const detectedDirect = new Set<string>(directNames)
  const edges = new Map<string, Set<string>>()
  const gems: Array<{ name: string, version: string }> = []

  let section = ''
  let currentGem: string | null = null

  for (const rawLine of lines) {
    if (/^[A-Z][A-Z ]+$/.test(rawLine.trim()) && !rawLine.startsWith(' ')) {
      section = rawLine.trim()
      currentGem = null
      continue
    }

    if (section === 'DEPENDENCIES') {
      const m = rawLine.match(/^\s{2}([\w.-]+)/)
      if (m)
        detectedDirect.add(m[1])
      continue
    }

    if (section === 'GEM') {
      // 4-space indent: gem spec (`    rails (7.1.3)`)
      const spec = rawLine.match(/^ {4}([\w.-]+)\s+\((\d[^)\s-]*)/)
      if (spec) {
        currentGem = spec[1]
        gems.push({ name: spec[1], version: spec[2] })
        continue
      }
      // 6-space indent: transitive dependency (`      activesupport (= 7.1.3)`)
      const dep = rawLine.match(/^ {6}([\w.-]+)/)
      if (dep && currentGem) {
        const set = edges.get(currentGem) ?? new Set<string>()
        set.add(dep[1])
        edges.set(currentGem, set)
      }
    }
  }

  const paths = detectedDirect.size > 0 ? buildShortestPaths(detectedDirect, edges) : new Map<string, string[]>()
  const dedup = new Map<string, LockfilePackage>()
  for (const { name, version } of gems) {
    const id = `${name}@${version}`
    if (!dedup.has(id)) {
      const isTransitive = detectedDirect.size > 0 ? !detectedDirect.has(name) : false
      dedup.set(id, {
        name,
        version,
        ecosystem: 'RubyGems',
        file,
        isTransitive,
        dependencyPath: isTransitive ? (paths.get(name) ?? []) : [],
      })
    }
  }
  return [...dedup.values()]
}

/**
 * Parse Stacks / Pantry `pantry.lock` (v1 and v2) resolved npm packages with
 * workspace direct dependency tracking and transitive paths.
 */
export function parsePantryLock(
  content: string,
  file = 'pantry.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  interface PantryLockDoc {
    workspaces?: Record<string, {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }>
    packages?: Record<string, {
      name?: string
      version?: string
      source?: string
      dependencies?: Record<string, string>
    }>
  }

  let parsed: PantryLockDoc
  try {
    parsed = JSON.parse(content) as PantryLockDoc
  }
  catch {
    return []
  }

  const detectedDirect = new Set<string>(directNames)
  for (const ws of Object.values(parsed.workspaces ?? {})) {
    for (const section of [ws.dependencies, ws.devDependencies, ws.optionalDependencies, ws.peerDependencies]) {
      if (!section)
        continue
      for (const name of Object.keys(section))
        detectedDirect.add(name)
    }
  }

  const edges = new Map<string, Set<string>>()
  const npmEntries: Array<{ name: string, version: string }> = []
  for (const pkg of Object.values(parsed.packages ?? {})) {
    if (!pkg?.name || !pkg?.version)
      continue
    // Only query npm packages against OSV's npm ecosystem (system/pantry binaries
    // like `gnu.org/readline` use domain/path names that OSV does not index under npm,
    // while unscoped npm packages like `lodash.merge` or `socket.io` contain `.` without `/`).
    if (pkg.source && pkg.source !== 'npm')
      continue
    if (!pkg.source && pkg.name.includes('/') && !pkg.name.startsWith('@'))
      continue

    npmEntries.push({ name: pkg.name, version: pkg.version })
    if (pkg.dependencies) {
      const set = edges.get(pkg.name) ?? new Set<string>()
      for (const dep of Object.keys(pkg.dependencies))
        set.add(dep)
      edges.set(pkg.name, set)
    }
  }

  const paths = detectedDirect.size > 0 ? buildShortestPaths(detectedDirect, edges) : new Map<string, string[]>()
  const dedup = new Map<string, LockfilePackage>()
  for (const { name, version } of npmEntries) {
    const id = `${name}@${version}`
    if (!dedup.has(id)) {
      const isTransitive = detectedDirect.size > 0 ? !detectedDirect.has(name) : false
      dedup.set(id, {
        name,
        version,
        ecosystem: 'npm',
        file,
        isTransitive,
        dependencyPath: isTransitive ? (paths.get(name) ?? []) : [],
      })
    }
  }

  return [...dedup.values()]
}

/** What a lockfile parser needs beyond the lockfile itself. */
export interface LockfileContext {
  /** Names the project depends on directly, for formats that do not record them */
  directNames?: Set<string>
  /** The `go.mod` beside a `go.sum`, which is what says which versions are in use */
  goMod?: string
}

/** Lockfile names by the OSV ecosystem whose packages they pin. */
export const LOCKFILES_BY_ECOSYSTEM: Readonly<Record<string, readonly string[]>> = {
  'npm': ['bun.lock', 'pantry.lock', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
  'Packagist': ['composer.lock'],
  'crates.io': ['Cargo.lock'],
  'Go': ['go.sum'],
  'PyPI': ['uv.lock', 'poetry.lock', 'Pipfile.lock'],
  'RubyGems': ['Gemfile.lock'],
}

/**
 * The ecosystem a lockfile pins packages for.
 *
 * @param path - Lockfile path; only the file name is considered
 * @returns The OSV ecosystem, or null when the file is not a supported lockfile
 */
export function lockfileEcosystem(path: string): string | null {
  const name = path.split('/').pop() ?? ''
  return Object.entries(LOCKFILES_BY_ECOSYSTEM).find(([, names]) => names.includes(name))?.[0] ?? null
}

/**
 * Parse a lockfile in whichever supported format its name says it is.
 *
 * @param path - Lockfile path, recorded on each package
 * @param content - Lockfile content
 * @param context - Direct dependencies and `go.mod`, where the format needs them
 * @returns The packages it pins, empty when the format is not supported
 */
export function parseLockfile(path: string, content: string, context: LockfileContext = {}): LockfilePackage[] {
  const { directNames, goMod } = context

  switch (path.split('/').pop()) {
    case 'bun.lock':
      return parseBunLock(content, path)
    case 'package-lock.json':
      return parsePackageLock(content, path, directNames)
    case 'pnpm-lock.yaml':
      return parsePnpmLock(content, path)
    case 'yarn.lock':
      return parseYarnLock(content, path, directNames)
    case 'pantry.lock':
      return parsePantryLock(content, path, directNames)
    case 'composer.lock':
      return parseComposerLock(content, path, directNames)
    case 'Cargo.lock':
      return parseCargoLock(content, path, directNames)
    case 'go.sum':
      return parseGoSum(content, path, goMod)
    case 'uv.lock':
    case 'poetry.lock':
      return parsePythonTomlLock(content, path, directNames)
    case 'Pipfile.lock':
      return parsePipfileLock(content, path, directNames)
    case 'Gemfile.lock':
      return parseGemfileLock(content, path, directNames)
    default:
      return []
  }
}

/**
 * Why a lockfile's packages cannot be read, if they cannot.
 *
 * {@link parseLockfile} returns no packages for one it does not understand,
 * which looks the same as a project without dependencies.
 *
 * @param path - Lockfile path; only the file name is considered
 * @param content - Lockfile content
 * @returns The reason, or null when the lockfile can be read
 */
export function lockfileProblem(path: string, content: string): string | null {
  const name = path.split('/').pop() ?? ''
  if (name === 'bun.lockb')
    return 'it is in Bun\'s old binary format; `bun install --save-text-lockfile` writes a readable one'
  if (/^<{7} /m.test(content))
    return 'it has unresolved merge conflicts'

  if (name === 'pnpm-lock.yaml') {
    const version = /^lockfileVersion:\s*['"]?([\d.]+)/m.exec(content)?.[1]
    if (!version)
      return 'it does not say which format it is in'
    if (Number.parseFloat(version) < 6)
      return `format ${version} is not supported; pnpm 8 and later write a newer one`
    try {
      Bun.YAML.parse(content)
    }
    catch {
      return 'it is not valid YAML'
    }
    return null
  }

  if (['uv.lock', 'poetry.lock'].includes(name)) {
    try {
      Bun.TOML.parse(content)
    }
    catch {
      return 'it is not valid TOML'
    }
  }

  if (['bun.lock', 'package-lock.json', 'pantry.lock', 'composer.lock', 'Pipfile.lock'].includes(name)) {
    try {
      parseJsonc(content)
    }
    catch {
      return 'it is not valid JSON'
    }
  }
  return null
}

/** Read a file, or undefined when it is missing or unreadable. */
function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf-8')
  }
  catch {
    return undefined
  }
}

/**
 * Discover and parse all supported lockfiles in `rootDir` (including nested
 * projects like `bench/routing/bun.lock`) so vulnerability audits cover direct
 * and transitive dependencies across the entire repository just like Dependabot.
 *
 * @param rootDir - Repository to search
 * @param directNamesByEcosystem - What manifests declare, for formats that do not record it
 * @param ignorePaths - Globs of lockfiles to leave out
 * @returns The packages every lockfile pins, and which lockfiles could not be read
 */
export function scanLockfilePackages(
  rootDir: string,
  directNamesByEcosystem?: Map<string, Set<string>>,
  ignorePaths: string[] = [],
): LockfileScanResult {
  const lockfiles: string[] = []
  const packages: LockfilePackage[] = []
  const unreadable: LockfileScanResult['unreadable'] = []

  if (!existsSync(rootDir))
    return { lockfiles, packages, unreadable }

  // A matcher without patterns matches everything.
  const ignored = ignorePaths.length > 0 ? createPathMatcher(ignorePaths) : null
  const discovered = discoverLockfiles(rootDir).filter(path => !ignored?.matches(path))
  for (const path of discovered) {
    // Bun reads the text lockfile when both are there.
    if (path.endsWith('bun.lockb') && discovered.includes(path.slice(0, -1)))
      continue

    lockfiles.push(path)
    const content = readOptional(join(rootDir, path))
    const reason = content === undefined ? 'it cannot be opened' : lockfileProblem(path, content)
    if (content === undefined || reason) {
      unreadable.push({ file: path, reason: reason ?? '' })
      continue
    }

    const ecosystem = lockfileEcosystem(path)
    packages.push(...parseLockfile(path, content, {
      directNames: ecosystem ? directNamesByEcosystem?.get(ecosystem) : undefined,
      goMod: ecosystem === 'Go' ? readOptional(join(rootDir, dirname(path), 'go.mod')) : undefined,
    }))
  }

  return { lockfiles, packages, unreadable }
}
