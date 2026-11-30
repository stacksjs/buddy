import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const IGNORED_DIRS = new Set([
  'node_modules',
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
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'composer.lock',
  'Cargo.lock',
  'go.sum',
])

function isIgnoredRelativePath(relDir: string): boolean {
  const normalized = relDir.replace(/\\/g, '/')
  return normalized === 'storage/framework/runtime'
    || normalized.startsWith('storage/framework/runtime/')
    || normalized === 'storage/framework/stx'
    || normalized.startsWith('storage/framework/stx/')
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
  const version = trimmed.slice(atIndex + 1).replace(/^\D*(?=\d)/, '')
  if (!name || !version || !/^\d/.test(version))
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
  for (const ws of Object.values(parsed.workspaces ?? {})) {
    for (const group of [ws.dependencies, ws.devDependencies, ws.peerDependencies, ws.optionalDependencies]) {
      for (const name of Object.keys(group ?? {}))
        directNames.add(name)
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

  for (const [key, node] of nodesByKey) {
    // Top-level direct dependency (key === package name, not nested under a parent)
    if (directNames.has(node.name) && key === node.name) {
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
    const isDirect = directNames.has(node.name) && key === node.name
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

    // Build adjacency map for BFS paths
    const nodeByPath = new Map<string, { name: string, version: string, deps: string[] }>()
    const pathByName = new Map<string, string[]>()

    for (const [pkgPath, entry] of Object.entries<any>(parsed.packages)) {
      if (!pkgPath || !entry || typeof entry.version !== 'string')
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

    const chainByPath = new Map<string, string[]>()
    const queue: string[] = []
    for (const [pkgPath, node] of nodeByPath) {
      if (pkgPath === `node_modules/${node.name}` && directNames.has(node.name)) {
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
      const isDirect = pkgPath === `node_modules/${node.name}` && directNames.has(node.name)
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
      if (!existing || (existing.isTransitive && !candidate.isTransitive))
        dedup.set(id, candidate)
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

    if (section === 'importers' || section === 'dependencies' || section === 'devDependencies') {
      if (/^\s{2,4}(?:dependencies|devDependencies|optionalDependencies|peerDependencies):/.test(line)) {
        inDepGroup = true
        continue
      }
      if (inDepGroup) {
        const depRegex = new RegExp('^\\s{4,8}[\'"]?(@?[a-zA-Z0-9._/-]+)[\'"]?:\\s*')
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
        const idx = clean.lastIndexOf('@')
        return idx > 0 ? clean.slice(0, idx) : ''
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
 * Parse PHP `composer.lock` resolved packages.
 */
export function parseComposerLock(content: string, file = 'composer.lock'): LockfilePackage[] {
  let parsed: { packages?: Array<{ name?: string, version?: string }>, 'packages-dev'?: Array<{ name?: string, version?: string }> }
  try {
    parsed = JSON.parse(content)
  }
  catch {
    return []
  }

  const dedup = new Map<string, LockfilePackage>()
  for (const list of [parsed.packages ?? [], parsed['packages-dev'] ?? []]) {
    for (const pkg of list) {
      if (!pkg.name || !pkg.version)
        continue
      const version = pkg.version.replace(/^v/i, '')
      if (!/^\d/.test(version))
        continue
      const id = `${pkg.name}@${version}`
      if (!dedup.has(id)) {
        dedup.set(id, {
          name: pkg.name,
          version,
          ecosystem: 'Packagist',
          file,
          isTransitive: false,
          dependencyPath: [],
        })
      }
    }
  }

  return [...dedup.values()]
}

/**
 * Parse Rust `Cargo.lock` resolved crates.
 */
export function parseCargoLock(content: string, file = 'Cargo.lock'): LockfilePackage[] {
  const dedup = new Map<string, LockfilePackage>()
  const blocks = content.split('[[package]]').slice(1)

  for (const block of blocks) {
    const nameMatch = block.match(/^\s*name\s*=\s*"([^"]+)"/m)
    const versionMatch = block.match(/^\s*version\s*=\s*"([^"]+)"/m)
    if (!nameMatch || !versionMatch)
      continue
    const id = `${nameMatch[1]}@${versionMatch[1]}`
    if (!dedup.has(id)) {
      dedup.set(id, {
        name: nameMatch[1],
        version: versionMatch[1],
        ecosystem: 'crates.io',
        file,
        isTransitive: false,
        dependencyPath: [],
      })
    }
  }

  return [...dedup.values()]
}

/**
 * Parse Go `go.sum` resolved modules.
 */
export function parseGoSum(content: string, file = 'go.sum'): LockfilePackage[] {
  const dedup = new Map<string, LockfilePackage>()
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    if (!line)
      continue
    const parts = line.split(/\s+/)
    if (parts.length < 2)
      continue
    const name = parts[0]
    const version = parts[1].replace(/\/go\.mod$/, '').replace(/^v/, '')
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
 * Discover and parse all supported lockfiles in `rootDir` (including nested
 * projects like `bench/routing/bun.lock`) so vulnerability audits cover direct
 * and transitive dependencies across the entire repository just like Dependabot.
 */
export function scanLockfilePackages(
  rootDir: string,
  directNamesByEcosystem?: Map<string, Set<string>>,
): LockfileScanResult {
  const lockfiles: string[] = []
  const packages: LockfilePackage[] = []

  if (!existsSync(rootDir))
    return { lockfiles, packages }

  const discovered = discoverLockfiles(rootDir)

  for (const relPath of discovered) {
    const full = join(rootDir, relPath)
    let content: string
    try {
      content = readFileSync(full, 'utf-8')
    }
    catch {
      continue
    }

    const base = relPath.split('/').pop() ?? ''
    lockfiles.push(relPath)

    if (base === 'bun.lock')
      packages.push(...parseBunLock(content, relPath))
    else if (base === 'package-lock.json')
      packages.push(...parsePackageLock(content, relPath))
    else if (base === 'pnpm-lock.yaml')
      packages.push(...parsePnpmLock(content, relPath))
    else if (base === 'yarn.lock')
      packages.push(...parseYarnLock(content, relPath, directNamesByEcosystem?.get('npm')))
    else if (base === 'composer.lock')
      packages.push(...parseComposerLock(content, relPath))
    else if (base === 'Cargo.lock')
      packages.push(...parseCargoLock(content, relPath))
    else if (base === 'go.sum')
      packages.push(...parseGoSum(content, relPath))
  }

  return { lockfiles, packages }
}
