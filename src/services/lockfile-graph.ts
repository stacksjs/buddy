import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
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

  const directNames = new Set<string>()
  const workspaceDirectKeys = new Set<string>()
  for (const [wsPath, ws] of Object.entries(parsed.workspaces ?? {})) {
    for (const group of [ws.dependencies, ws.devDependencies, ws.peerDependencies, ws.optionalDependencies]) {
      for (const name of Object.keys(group ?? {})) {
        directNames.add(name)
        if (wsPath)
          workspaceDirectKeys.add(`${wsPath}/${name}`)
      }
    }
  }

  // Keyed by lockfile package key (e.g. `hono` or `@scope/pkg/nested`)
  const nodesByKey = new Map<string, { name: string, version: string, deps: string[] }>()
  const keysByName = new Map<string, string[]>()

  for (const [key, entry] of Object.entries(parsed.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string')
      continue
    const spec = splitNpmSpec(entry[0])
    if (!spec)
      continue

    const meta = (entry[2] && typeof entry[2] === 'object') ? entry[2] as Record<string, unknown> : {}
    const deps = new Set<string>()
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      const map = meta[field]
      if (map && typeof map === 'object') {
        for (const depName of Object.keys(map as Record<string, unknown>))
          deps.add(depName)
      }
    }

    nodesByKey.set(key, { name: spec.name, version: spec.version, deps: [...deps] })
    const list = keysByName.get(spec.name) ?? []
    list.push(key)
    keysByName.set(spec.name, list)
  }

  // BFS from direct dependencies to compute shortest path to each resolved package key.
  const pathByKey = new Map<string, string[]>()
  const queue: string[] = []

  const isDirectBunKey = (key: string, nodeName: string): boolean =>
    (directNames.has(nodeName) && key === nodeName)
    || directNames.has(key)
    || workspaceDirectKeys.has(key)

  for (const [key, node] of nodesByKey) {
    if (isDirectBunKey(key, node.name)) {
      pathByKey.set(key, [`${node.name}@${node.version}`])
      queue.push(key)
    }
  }

  let head = 0
  while (head < queue.length) {
    const currentKey = queue[head++]
    const currentNode = nodesByKey.get(currentKey)
    const currentPath = pathByKey.get(currentKey)
    if (!currentNode || !currentPath)
      continue

    for (const depName of currentNode.deps) {
      // Bun represents nested overrides as `<parent>/<depName>` when not hoisted.
      const nestedKey = `${currentKey}/${depName}`
      const candidateKeys = nodesByKey.has(nestedKey)
        ? [nestedKey]
        : (nodesByKey.has(depName) ? [depName] : (keysByName.get(depName) ?? []))

      for (const targetKey of candidateKeys) {
        if (pathByKey.has(targetKey))
          continue
        const targetNode = nodesByKey.get(targetKey)
        if (!targetNode)
          continue
        pathByKey.set(targetKey, [...currentPath, `${targetNode.name}@${targetNode.version}`])
        queue.push(targetKey)
      }
    }
  }

  const dedup = new Map<string, LockfilePackage>()
  for (const [key, node] of nodesByKey) {
    const id = `${node.name}@${node.version}`
    const isDirect = isDirectBunKey(key, node.name)
    const fullPath = pathByKey.get(key) ?? []
    const candidate: LockfilePackage = {
      name: node.name,
      version: node.version,
      ecosystem: 'npm',
      file,
      isTransitive: !isDirect,
      dependencyPath: isDirect ? [] : fullPath,
    }

    const existing = dedup.get(id)
    if (!existing) {
      dedup.set(id, candidate)
    }
    else if (existing.isTransitive && !candidate.isTransitive) {
      dedup.set(id, candidate)
    }
    else if (existing.isTransitive && candidate.dependencyPath.length > 0 && (existing.dependencyPath.length === 0 || candidate.dependencyPath.length < existing.dependencyPath.length)) {
      dedup.set(id, candidate)
    }
  }

  return [...dedup.values()]
}

/**
 * Parse npm `package-lock.json` (lockfileVersion 2/3 `packages` map or v1 `dependencies`).
 */
export function parsePackageLock(content: string, file = 'package-lock.json'): LockfilePackage[] {
  let parsed: Record<string, any>
  try {
    parsed = JSON.parse(content)
  }
  catch {
    return []
  }

  const dedup = new Map<string, LockfilePackage>()

  if (parsed.packages && typeof parsed.packages === 'object') {
    const rootPkg = parsed.packages[''] ?? {}
    const directNames = new Set<string>([
      ...Object.keys(rootPkg.dependencies ?? {}),
      ...Object.keys(rootPkg.devDependencies ?? {}),
      ...Object.keys(rootPkg.optionalDependencies ?? {}),
      ...Object.keys(rootPkg.peerDependencies ?? {}),
    ])
    const workspaceDirectPaths = new Set<string>()

    // Build adjacency map for BFS paths
    const nodeByPath = new Map<string, { name: string, version: string, deps: string[] }>()
    const pathByName = new Map<string, string[]>()

    for (const [pkgPath, entry] of Object.entries<any>(parsed.packages)) {
      if (!pkgPath || !entry)
        continue

      // Local workspace packages live outside `node_modules/`. Harvest their
      // direct dependencies instead of emitting local packages as npm registry packages.
      if (!pkgPath.includes('node_modules/')) {
        for (const group of [entry.dependencies, entry.devDependencies, entry.optionalDependencies, entry.peerDependencies]) {
          for (const depName of Object.keys(group ?? {})) {
            directNames.add(depName)
            workspaceDirectPaths.add(`${pkgPath.replace(/\/$/, '')}/node_modules/${depName}`)
          }
        }
        continue
      }

      if (typeof entry.version !== 'string')
        continue
      const segments = pkgPath.split('node_modules/').filter(Boolean)
      const name = entry.name || segments[segments.length - 1]?.replace(/\/$/, '')
      if (!name)
        continue
      const deps = [
        ...Object.keys(entry.dependencies ?? {}),
        ...Object.keys(entry.optionalDependencies ?? {}),
        ...Object.keys(entry.peerDependencies ?? {}),
      ]
      nodeByPath.set(pkgPath, { name, version: entry.version, deps })
      const list = pathByName.get(name) ?? []
      list.push(pkgPath)
      pathByName.set(name, list)
    }

    const isDirectPkgLockPath = (pkgPath: string, name: string): boolean =>
      (pkgPath === `node_modules/${name}` && directNames.has(name))
      || workspaceDirectPaths.has(pkgPath)

    const chainByPath = new Map<string, string[]>()
    const queue: string[] = []
    for (const [pkgPath, node] of nodeByPath) {
      if (isDirectPkgLockPath(pkgPath, node.name)) {
        chainByPath.set(pkgPath, [`${node.name}@${node.version}`])
        queue.push(pkgPath)
      }
    }

    let head = 0
    while (head < queue.length) {
      const curr = queue[head++]
      const node = nodeByPath.get(curr)
      const chain = chainByPath.get(curr)
      if (!node || !chain)
        continue
      for (const depName of node.deps) {
        const nested = `${curr}/node_modules/${depName}`
        const hoisted = `node_modules/${depName}`
        const target = nodeByPath.has(nested) ? nested : (nodeByPath.has(hoisted) ? hoisted : pathByName.get(depName)?.[0])
        if (!target || chainByPath.has(target))
          continue
        const targetNode = nodeByPath.get(target)!
        chainByPath.set(target, [...chain, `${targetNode.name}@${targetNode.version}`])
        queue.push(target)
      }
    }

    for (const [pkgPath, node] of nodeByPath) {
      const id = `${node.name}@${node.version}`
      const isDirect = isDirectPkgLockPath(pkgPath, node.name)
      const chain = chainByPath.get(pkgPath) ?? []
      const candidate: LockfilePackage = {
        name: node.name,
        version: node.version,
        ecosystem: 'npm',
        file,
        isTransitive: !isDirect,
        dependencyPath: isDirect ? [] : chain,
      }
      const existing = dedup.get(id)
      if (!existing || (existing.isTransitive && !candidate.isTransitive)) {
        dedup.set(id, candidate)
      }
      else if (existing.isTransitive && candidate.dependencyPath.length > 0 && (existing.dependencyPath.length === 0 || candidate.dependencyPath.length < existing.dependencyPath.length)) {
        dedup.set(id, candidate)
      }
    }
  }
  else if (parsed.dependencies && typeof parsed.dependencies === 'object') {
    const walk = (deps: Record<string, any>, parentPath: string[]) => {
      for (const [name, info] of Object.entries<any>(deps)) {
        if (!info || typeof info.version !== 'string')
          continue
        const chain = [...parentPath, `${name}@${info.version}`]
        const isDirect = parentPath.length === 0
        const id = `${name}@${info.version}`
        if (!dedup.has(id) || isDirect) {
          dedup.set(id, {
            name,
            version: info.version,
            ecosystem: 'npm',
            file,
            isTransitive: !isDirect,
            dependencyPath: isDirect ? [] : chain,
          })
        }
        if (info.dependencies)
          walk(info.dependencies, chain)
      }
    }
    walk(parsed.dependencies, [])
  }

  return [...dedup.values()]
}

/**
 * Parse `pnpm-lock.yaml` resolved packages (v6 and v9 formats).
 */
export function parsePnpmLock(content: string, file = 'pnpm-lock.yaml'): LockfilePackage[] {
  const dedup = new Map<string, LockfilePackage>()
  const directNames = new Set<string>()
  const lines = content.split('\n')

  let section = ''
  let inDepGroup = false

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (/^[a-zA-Z0-9_-]+:/.test(line)) {
      section = line.slice(0, line.indexOf(':'))
      inDepGroup = false
      continue
    }

    if (section === 'dependencies' || section === 'devDependencies' || section === 'optionalDependencies' || section === 'peerDependencies') {
      // pnpm v6 single-package lockfiles put direct deps directly under top-level sections at 2-space indent.
      const match = /^ {2}[\u0027\u0022]?(@?[a-zA-Z0-9._/-]+)[\u0027\u0022]?:\s*/.exec(line)
      if (match && !['specifier', 'version'].includes(match[1]))
        directNames.add(match[1])
    }
    else if (section === 'importers') {
      if (/^ {2}\S/.test(line)) {
        inDepGroup = false
        continue
      }
      if (/^ {4}(?:dependencies|devDependencies|optionalDependencies|peerDependencies):/.test(line)) {
        inDepGroup = true
        continue
      }
      if (/^ {4}\S/.test(line)) {
        inDepGroup = false
        continue
      }
      if (inDepGroup) {
        const depRegex = /^ {6}[\u0027\u0022]?(@?[a-zA-Z0-9._/-]+)[\u0027\u0022]?:\s*/
        const match = depRegex.exec(line)
        if (match && !['specifier', 'version'].includes(match[1]))
          directNames.add(match[1])
      }
    }

    if (section === 'packages') {
      // Matches both v9 (`  hono@4.13.23:`) and v6 (`  /hono@4.13.23:` or `  /@scope/pkg@1.0.0:`)
      const pkgRegex = new RegExp('^\\s{2}[\'"]?/?(@?[^@\\s:(\'"]+)@([^:\\s(\'"]+)')
      const match = pkgRegex.exec(line)
      if (!match)
        continue
      const name = match[1]
      const version = match[2].replace(/_.*/, '')
      if (!name || !version || !/^\d/.test(version))
        continue
      const id = `${name}@${version}`
      if (!dedup.has(id)) {
        dedup.set(id, {
          name,
          version,
          ecosystem: 'npm',
          file,
          isTransitive: !directNames.has(name),
          dependencyPath: [],
        })
      }
    }
  }

  return [...dedup.values()]
}

/**
 * Parse `yarn.lock` (v1 classic and Berry formats).
 */
export function parseYarnLock(content: string, file = 'yarn.lock', directNames: ReadonlySet<string> = new Set()): LockfilePackage[] {
  const dedup = new Map<string, LockfilePackage>()
  const lines = content.split('\n')
  let currentNames: string[] = []

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    if (!line || line.startsWith('#'))
      continue

    if (!line.startsWith(' ') && line.endsWith(':')) {
      const header = line.slice(0, -1)
      currentNames = header.split(',').map((part) => {
        const clean = part.trim().replace(/^["']|["']$/g, '')
        // Find the first `@` after an optional leading scope `@`, so Yarn Berry
        // `patch:` and npm alias `alias@npm:real@^1.0.0` specifiers stay intact.
        const sep = clean.startsWith('@') ? clean.indexOf('@', 1) : clean.indexOf('@')
        if (sep <= 0)
          return ''
        const rest = clean.slice(sep + 1)
        const aliasMatch = /^npm:(@?[^@]+)@/.exec(rest)
        return aliasMatch ? aliasMatch[1] : clean.slice(0, sep)
      }).filter(Boolean)
      continue
    }

    const verMatch = line.match(/^\s{2}version(?::\s*|\s+)["']?([^"'\s]+)["']?/)
    if (verMatch && currentNames.length > 0) {
      const version = verMatch[1]
      if (/^\d/.test(version)) {
        for (const name of currentNames) {
          const id = `${name}@${version}`
          if (!dedup.has(id)) {
            dedup.set(id, {
              name,
              version,
              ecosystem: 'npm',
              file,
              isTransitive: directNames.size > 0 ? !directNames.has(name) : false,
              dependencyPath: [],
            })
          }
        }
      }
      currentNames = []
    }
  }

  return [...dedup.values()]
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
 * and `// indirect` requirements are accurately marked transitive.
 */
export function parseGoSum(
  content: string,
  file = 'go.sum',
  goModContent?: string,
): LockfilePackage[] {
  const activeGoMod = new Map<string, { version: string, indirect: boolean }>()
  if (goModContent) {
    let inRequireBlock = false
    for (const rawLine of goModContent.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('//'))
        continue
      if (/^require\s*\(/.test(line)) {
        inRequireBlock = true
        continue
      }
      if (inRequireBlock && line === ')') {
        inRequireBlock = false
        continue
      }
      const single = line.match(/^require\s+(\S+)\s+(v\S+)(.*)$/)
      const block = inRequireBlock ? line.match(/^(\S+)\s+(v\S+)(.*)$/) : null
      const match = single ?? block
      if (match) {
        const modName = match[1]
        const version = match[2].replace(/^v/, '').replace(/\+incompatible$/, '')
        const indirect = match[3].includes('// indirect')
        if (/^\d/.test(version))
          activeGoMod.set(modName, { version, indirect })
      }
    }
  }

  if (activeGoMod.size > 0) {
    return [...activeGoMod.entries()].map(([name, info]) => ({
      name,
      version: info.version,
      ecosystem: 'Go',
      file,
      isTransitive: info.indirect,
      dependencyPath: [],
    }))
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

/**
 * Parse Python `uv.lock` or `poetry.lock` (`[[package]]` TOML blocks) with graph paths.
 */
export function parsePythonTomlLock(
  content: string,
  file = 'uv.lock',
  directNames: Set<string> = new Set(),
): LockfilePackage[] {
  const blocks = content.split('[[package]]').slice(1)
  const edges = new Map<string, Set<string>>()
  const entries: Array<{ name: string, version: string }> = []
  const normalizedDirect = new Set([...directNames].map(n => n.toLowerCase().replace(/[-_.]+/g, '-')))

  for (const block of blocks) {
    const nameMatch = block.match(/^\s*name\s*=\s*\u0022([^\u0022]+)\u0022/m)
    const versionMatch = block.match(/^\s*version\s*=\s*\u0022([^\u0022]+)\u0022/m)
    if (!nameMatch || !versionMatch)
      continue
    const name = nameMatch[1]
    const version = versionMatch[1]
    const isLocalProject = /^\s*source\s*=\s*\{\s*(?:virtual|editable|path)\s*=/m.test(block)

    const norm = name.toLowerCase().replace(/[-_.]+/g, '-')
    const set = edges.get(norm) ?? new Set<string>()
    // uv.lock: `dependencies = [{ name = "foo" }, ...]`
    const uvDeps = block.match(/^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m)
    if (uvDeps) {
      for (const m of uvDeps[1].matchAll(/name\s*=\s*\u0022([^\u0022]+)\u0022/g)) {
        const depNorm = m[1].toLowerCase().replace(/[-_.]+/g, '-')
        set.add(depNorm)
        if (isLocalProject)
          normalizedDirect.add(depNorm)
      }
    }
    // poetry.lock: `[package.dependencies]\nfoo = "^1.0"`
    const poetryDeps = block.match(/\[package\.dependencies\]([\s\S]*?)(?=\n\[|$)/)
    if (poetryDeps) {
      for (const m of poetryDeps[1].matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)) {
        const depNorm = m[1].toLowerCase().replace(/[-_.]+/g, '-')
        set.add(depNorm)
        if (isLocalProject)
          normalizedDirect.add(depNorm)
      }
    }
    edges.set(norm, set)

    if (isLocalProject)
      continue
    entries.push({ name, version })
  }

  const paths = normalizedDirect.size > 0 ? buildShortestPaths(normalizedDirect, edges) : new Map<string, string[]>()
  const dedup = new Map<string, LockfilePackage>()
  for (const { name, version } of entries) {
    const id = `${name}@${version}`
    if (!dedup.has(id)) {
      const norm = name.toLowerCase().replace(/[-_.]+/g, '-')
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

  const normalizedDirect = new Set([...directNames].map(n => n.toLowerCase().replace(/[-_.]+/g, '-')))
  const dedup = new Map<string, LockfilePackage>()
  for (const section of [parsed.default ?? {}, parsed.develop ?? {}]) {
    for (const [name, meta] of Object.entries(section)) {
      const version = meta?.version?.replace(/^==\s*/, '').trim()
      if (!version)
        continue
      const id = `${name}@${version}`
      if (!dedup.has(id)) {
        const norm = name.toLowerCase().replace(/[-_.]+/g, '-')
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
      return parsePackageLock(content, path)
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
    return Number.parseFloat(version) < 6 ? `format ${version} is not supported; pnpm 8 and later write a newer one` : null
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
