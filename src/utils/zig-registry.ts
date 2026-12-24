import process from 'node:process'
import { getGitHubApiUrl } from './endpoints'
import { fetchWithTimeout } from './http'
import { getDefaultLogger } from './logger'

/** A GitHub-hosted Zig dependency, parsed out of its tarball URL. */
export interface ZigSource {
  owner: string
  repo: string
  /** Version embedded in the URL, without any `v` prefix */
  version: string
  /** Whether the tag in the URL carried a `v` prefix */
  hasVPrefix: boolean
}

/**
 * Parse the owner, repository and version out of a Zig dependency URL.
 *
 * Zig manifests point at tarballs rather than a registry, so the upstream
 * project has to be recovered from the URL. Only GitHub URLs are recognised —
 * other hosts have no uniform way to enumerate releases.
 *
 * @param url - The `.url` field of a dependency
 * @returns The parsed source, or `null` when the URL is not a GitHub tarball
 * @example
 * ```ts
 * parseZigSource('https://github.com/zigimg/zigimg/archive/refs/tags/v0.1.0.tar.gz')
 * // => { owner: 'zigimg', repo: 'zigimg', version: '0.1.0', hasVPrefix: true }
 * ```
 */
const ZIG_ARCHIVE_SUFFIX = /\.(?:tar\.(?:gz|xz|zst|bz2)|tgz|zip)$/i

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/

export function parseZigSource(url: string): ZigSource | null {
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  }
  catch {
    return null
  }

  // Strictly require an HTTPS GitHub URL so malicious `.url` values in a PR's
  // build.zig.zon cannot inject CLI flags (`--global-cache-dir=...`) or `file://` URIs.
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com')
    return null

  const cleanPathname = parsed.pathname.replace(ZIG_ARCHIVE_SUFFIX, '')
  const match = cleanPathname.match(/^\/([^/]+)\/([^/]+)\/(?:archive|releases\/download)\/(?:refs\/tags\/)?(v?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/|$)/i)
  if (!match)
    return null

  const owner = match[1]
  const repo = match[2].replace(/\.git$/, '')
  if (!GITHUB_SEGMENT_RE.test(owner) || !GITHUB_SEGMENT_RE.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..')
    return null

  return {
    owner,
    repo,
    version: match[4],
    hasVPrefix: match[3].toLowerCase() === 'v',
  }
}

/**
 * Look up the latest release tag for a GitHub-hosted Zig dependency.
 *
 * @param source - Parsed dependency source
 * @param token - GitHub token, raising the anonymous rate limit when present
 * @returns The latest version without a `v` prefix, or `null` when unavailable
 */
export async function fetchLatestZigVersion(source: ZigSource, token?: string): Promise<string | null> {
  const logger = getDefaultLogger()

  try {
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'buddy',
    }
    if (token)
      headers.Authorization = `Bearer ${token}`

    if (!GITHUB_SEGMENT_RE.test(source.owner) || !GITHUB_SEGMENT_RE.test(source.repo))
      return null

    const response = await fetchWithTimeout(
      `${getGitHubApiUrl()}/repos/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/releases/latest`,
      { headers },
    )

    if (!response.ok) {
      logger.debug(`No latest release for ${source.owner}/${source.repo}: ${response.status}`)
      return null
    }

    const release = await response.json() as { tag_name?: string }
    if (!release.tag_name)
      return null

    const version = release.tag_name.trim().replace(/^v/i, '')
    return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version) ? version : null
  }
  catch (error) {
    logger.debug(`Failed to fetch latest Zig version for ${source.owner}/${source.repo}: ${error}`)
    return null
  }
}

/**
 * Build the tarball URL for a new version, preserving the original URL's shape.
 *
 * @param url - The current `.url` value
 * @param newVersion - Version to point at
 */
export function zigUrlForVersion(url: string, newVersion: string): string {
  const archiveMatch = ZIG_ARCHIVE_SUFFIX.exec(url)
  const suffix = archiveMatch ? archiveMatch[0] : ''
  const base = suffix ? url.slice(0, -suffix.length) : url

  const versionMatch = /\/(v?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\/|$)/i.exec(base)
  if (!versionMatch)
    return url

  const oldVersion = versionMatch[2]
  const cleanNew = newVersion.replace(/^v/i, '')
  const escapedOld = oldVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  // Scope replacement to the archive / releases/download portion so an owner or
  // repository name containing digits is never rewritten.
  const scopeMatch = /\/(?:archive|releases\/download)\//i.exec(base)
  const prefix = scopeMatch ? base.slice(0, scopeMatch.index) : ''
  const target = scopeMatch ? base.slice(scopeMatch.index) : base
  const updatedTarget = target.replace(new RegExp(`([/\\-_])(v?)${escapedOld}(?=[/\\-_.]|$)`, 'gi'), (_m, sep, v) =>
    `${sep}${v}${cleanNew}`)
  return `${prefix}${updatedTarget}${suffix}`
}

async function runZigWithTimeout(
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number, stdout: string, stderr: string } | null> {
  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe', detached: true, env: process.env })
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  try {
    const result = await Promise.race([
      Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode })),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          try {
            // The whole group: zig fetches through processes of its own.
            process.kill(-proc.pid, 'SIGKILL')
          }
          catch {
            // Process may already have exited.
          }
          resolve(null)
        }, timeoutMs)
      }),
    ])
    return timedOut ? null : result
  }
  finally {
    if (timer)
      clearTimeout(timer)
  }
}

/**
 * Whether the `zig` toolchain is available on this machine.
 *
 * Zig package hashes are content-addressed, so a manifest whose URL moved but
 * whose hash did not will fail `zig build` with a hash mismatch. Only `zig
 * fetch` can compute the replacement, which makes its availability a
 * precondition for proposing Zig updates at all.
 */
export async function isZigAvailable(): Promise<boolean> {
  try {
    const result = await runZigWithTimeout(['zig', 'version'], 10_000)
    return result?.exitCode === 0
  }
  catch {
    return false
  }
}

/**
 * Compute the Zig package hash for a tarball URL using `zig fetch`.
 *
 * @param url - Tarball URL to fetch
 * @returns The multihash string, or `null` when zig is unavailable or the
 * fetch failed
 */
export async function fetchZigHash(url: string): Promise<string | null> {
  const logger = getDefaultLogger()

  let parsed: URL
  try {
    parsed = new URL(url.trim())
  }
  catch {
    logger.warn(`⚠️ Refusing invalid URL for zig fetch: ${url}`)
    return null
  }
  if (parsed.protocol !== 'https:' || url.trim().startsWith('-')) {
    logger.warn(`⚠️ Refusing non-HTTPS URL for zig fetch: ${url}`)
    return null
  }

  try {
    // Zig has no `--`; it takes one for an unknown option. The href cannot be
    // read as an option either, since it starts with `https:`.
    const result = await runZigWithTimeout(['zig', 'fetch', parsed.href], 60_000)
    if (!result) {
      logger.warn(`⚠️ zig fetch timed out for ${url}`)
      return null
    }

    if (result.exitCode !== 0) {
      logger.warn(`⚠️ zig fetch failed for ${url}: ${result.stderr.trim()}`)
      return null
    }

    const hash = result.stdout.trim()
    return hash.length > 0 ? hash : null
  }
  catch (error) {
    logger.warn(`⚠️ Could not run zig fetch for ${url}: ${error}`)
    return null
  }
}
