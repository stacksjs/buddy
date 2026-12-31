import { Glob } from 'bun'
import { readdir } from 'node:fs/promises'
import { join, relative } from 'node:path'
import process from 'node:process'
import { fetchWithTimeout } from '../utils/http'

/** Directories never worth walking when looking for manifests. */
const SKIP_DIRECTORIES = new Set([
  'node_modules',
  'vendor',
  'target',
  '.git',
  '.venv',
  'venv',
  'dist',
  'build',
  '__pycache__',
  '.next',
  '.cache',
])

/** Escape a string for use inside a regular expression. */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Find files matching an adapter's manifest patterns.
 *
 * Depth-limited and skipping build output, because a repository with a
 * `node_modules` or a Rust `target/` contains thousands of manifests that
 * belong to dependencies rather than to the project — proposing updates for
 * those would be proposing to edit vendored code.
 *
 * @param dir - Directory to search
 * @param patterns - Filenames or globs to match against the base name
 * @param maxDepth - How deep to walk (default: 4)
 * @returns Repository-relative paths
 */
export async function detectFiles(dir: string, patterns: string[], maxDepth = 4): Promise<string[]> {
  const globs = patterns.map(pattern => new Glob(pattern))
  const found: string[] = []

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth)
      return

    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])

    for (const entry of entries) {
      const path = join(current, entry.name)

      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.'))
          await walk(path, depth + 1)
        continue
      }

      // Aliases are not writable project manifests. Do not classify symbolic
      // links, sockets or other non-regular entries as dependency files.
      if (!entry.isFile())
        continue

      const relativePath = relative(dir, path)
      if (globs.some(glob => glob.match(entry.name) || glob.match(relativePath)))
        found.push(relativePath)
    }
  }

  await walk(dir, 0)
  return found.sort()
}

/**
 * Ask a package registry for a JSON document.
 *
 * @param url - Endpoint to query
 * @param accept - Content types to ask for
 * @returns The document, or `null` when the registry has no such package
 * @throws When the registry could not answer. Reading an outage as an unknown
 * package would report every dependency as up to date
 */
export async function fetchRegistryJson<T>(url: string, accept?: string): Promise<T | null> {
  const response = await fetchRegistry(url, accept)
  return response ? await response.json() as T : null
}

/** {@link fetchRegistryJson} for endpoints that answer in plain text. */
export async function fetchRegistryText(url: string): Promise<string | null> {
  const response = await fetchRegistry(url)
  return response ? await response.text() : null
}

/**
 * Whether a registry a manifest names can be asked as it is.
 *
 * One with credentials in its URL, or a placeholder for them, cannot: they are
 * the package manager's to use.
 */
export function isQueryableUrl(url: string): boolean {
  if (/[${}]/.test(url) || !URL.canParse(url))
    return false
  const { protocol, username, password } = new URL(url)
  return (protocol === 'https:' || protocol === 'http:') && !username && !password
}

async function fetchRegistry(url: string, accept = 'application/json, text/plain'): Promise<Response | null> {
  const response = await fetchWithTimeout(url, { headers: { 'User-Agent': 'buddy (https://buddy.sh)', 'Accept': accept } })
  if (response.status === 404 || response.status === 410)
    return null
  if (!response.ok)
    throw new Error(`${new URL(url).host} answered ${response.status}`)
  return response
}

/** A lockfile and the command that regenerates it. */
export interface LockfileCommand {
  lockfile: string
  command: string[]
  /** Command for tool versions that reject the first one */
  fallback?: string[]
}

/**
 * Regenerate whichever lockfiles are present and whose tool is installed.
 *
 * Best-effort by design: a runner without `cargo` should still produce a pull
 * request, with a note saying the lockfile needs regenerating. Producing no
 * pull request at all because a toolchain is missing would hide the update
 * entirely, which is strictly worse than an incomplete one that says so.
 *
 * @param dir - Repository root
 * @param candidates - Lockfiles to try, in order
 * @returns Which lockfiles were regenerated, and a note about any that were not
 */
export async function regenerateWith(
  dir: string,
  candidates: LockfileCommand[],
): Promise<{ regenerated: string[], note?: string }> {
  const regenerated: string[] = []
  const missing: string[] = []

  for (const candidate of candidates) {
    if (!(await Bun.file(join(dir, candidate.lockfile)).exists()))
      continue

    const [tool] = candidate.command
    if (!(await commandAvailable(tool))) {
      missing.push(`${candidate.lockfile} (needs \`${candidate.command.join(' ')}\`)`)
      continue
    }

    let outcome = await runLockCommand(dir, candidate.command)
    if (outcome === 'failed' && candidate.fallback)
      outcome = await runLockCommand(dir, candidate.fallback)

    if (outcome === 'ok')
      regenerated.push(candidate.lockfile)
    else
      missing.push(`${candidate.lockfile} (\`${candidate.command.join(' ')}\` ${outcome === 'timed-out' ? 'timed out' : 'failed'})`)
  }

  return {
    regenerated,
    ...(missing.length > 0
      ? { note: `These lockfiles were not regenerated and need updating locally: ${missing.join(', ')}.` }
      : {}),
  }
}

/** Run one lockfile command, giving up on it after two minutes. */
async function runLockCommand(dir: string, command: string[]): Promise<'ok' | 'failed' | 'timed-out'> {
  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const proc = Bun.spawn(command, {
    cwd: dir,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
  })

  const timeoutTimer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill('SIGTERM')
    }
    catch {}
    killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      }
      catch {}
    }, 5000)
  }, 120_000)

  const exitCode = await proc.exited
  clearTimeout(timeoutTimer)
  if (killTimer)
    clearTimeout(killTimer)

  if (timedOut)
    return 'timed-out'
  return exitCode === 0 ? 'ok' : 'failed'
}

/** Whether a command exists on this runner. */
export async function commandAvailable(command: string): Promise<boolean> {
  try {
    return Bun.which(command, { PATH: process.env.PATH ?? '' }) !== null
  }
  catch {
    return false
  }
}

/**
 * Compare two dot-separated numeric versions with SemVer-compatible prerelease ordering.
 *
 * Prereleases (`1.0.0-alpha.1`, RubyGems `7.1.0.rc1`) sort *before* their corresponding
 * final release (`1.0.0`, `7.1.0`), and build metadata (`+incompatible`, `+build.1`) is
 * ignored during ordering.
 */
export function compareNumeric(a: string, b: string): number {
  const split = (version: string): { core: number[], pre: string[] } => {
    const withoutBuild = version.replace(/^[^\d]*/, '').split('+')[0] ?? ''
    const dashIndex = withoutBuild.indexOf('-')
    const coreStr = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex)
    const preStr = dashIndex === -1 ? '' : withoutBuild.slice(dashIndex + 1)

    const rawParts = coreStr.split('.')
    const firstAlphaIdx = rawParts.findIndex(part => /[a-z]/i.test(part))
    const numericParts = firstAlphaIdx === -1 ? rawParts : rawParts.slice(0, firstAlphaIdx)
    const dottedPre = firstAlphaIdx === -1 ? [] : rawParts.slice(firstAlphaIdx)

    return {
      core: numericParts.map(part => Number.parseInt(part, 10) || 0),
      pre: [...dottedPre, ...(preStr ? preStr.split('.') : [])],
    }
  }

  const left = split(a)
  const right = split(b)

  for (let index = 0; index < Math.max(left.core.length, right.core.length); index++) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0)
    if (diff !== 0)
      return diff
  }

  if (left.pre.length === 0 && right.pre.length === 0)
    return 0
  if (left.pre.length === 0)
    return 1
  if (right.pre.length === 0)
    return -1

  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index++) {
    const l = left.pre[index]
    const r = right.pre[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const lNum = /^\d+$/.test(l)
    const rNum = /^\d+$/.test(r)
    if (lNum && rNum) {
      const diff = Number(l) - Number(r)
      if (diff !== 0) return diff
    }
    else if (lNum !== rNum) {
      return lNum ? -1 : 1
    }
    else if (l !== r) {
      return l < r ? -1 : 1
    }
  }

  return 0
}

/** Classify a change between two dot-separated numeric versions. */
export function numericUpdateType(from: string, to: string): 'major' | 'minor' | 'patch' {
  const parse = (version: string): number[] =>
    version.replace(/^[^\d]*/, '').split(/[.-]/).map(part => Number.parseInt(part, 10) || 0)

  const a = parse(from)
  const b = parse(to)

  if ((a[0] ?? 0) !== (b[0] ?? 0))
    return 'major'
  if ((a[1] ?? 0) !== (b[1] ?? 0))
    return 'minor'
  return 'patch'
}
