import type { BuddyConfig } from '../types'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

/** Public GitHub API host, used when nothing else is configured. */
export const DEFAULT_GITHUB_API_URL = 'https://api.github.com'

/** Public GitHub web host, used for building human-facing links. */
export const DEFAULT_GITHUB_SERVER_URL = 'https://github.com'

/** Canonical Buddy repository URL for tool metadata and SARIF reports. */
export const BUDDY_REPOSITORY_URL: string = `${DEFAULT_GITHUB_SERVER_URL}/stacksjs/buddy`

/** Public npm registry host. */
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

/** Public GitLab API, used outside GitLab CI when nothing else is configured. */
export const DEFAULT_GITLAB_API_URL = 'https://gitlab.com/api/v4'

/** Public Packagist host. */
export const DEFAULT_COMPOSER_REGISTRY = 'https://packagist.org'

/** Strip trailing slashes so callers can always concatenate `/path` safely. */
function normalizeBase(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

function firstNonEmpty(...candidates: Array<string | undefined>): string | undefined {
  for (const candidate of candidates) {
    if (candidate && candidate.trim())
      return candidate
  }
  return undefined
}

/** The repository settings, when the addresses in them are GitHub's. */
function onGitHub(config?: BuddyConfig): BuddyConfig['repository'] {
  return (config?.repository?.provider ?? 'github') === 'github' ? config?.repository : undefined
}

/**
 * Resolve the GitHub REST API base URL.
 *
 * Precedence is explicit config, then `GITHUB_API_URL` — which GitHub Actions
 * sets automatically on both github.com and GitHub Enterprise Server runners —
 * then the public host. This is what lets buddy run unmodified on GHES.
 *
 * @param config - Optional loaded configuration
 * @returns Base URL with no trailing slash, e.g. `https://github.acme.com/api/v3`
 */
export function getGitHubApiUrl(config?: BuddyConfig): string {
  return normalizeBase(firstNonEmpty(
    onGitHub(config)?.apiUrl,
    process.env.GITHUB_API_URL,
    DEFAULT_GITHUB_API_URL,
  )!)
}

/**
 * Resolve the GitHub web base URL, used for links in PR bodies and dashboards.
 *
 * @param config - Optional loaded configuration
 * @returns Base URL with no trailing slash
 */
export function getGitHubServerUrl(config?: BuddyConfig): string {
  return normalizeBase(firstNonEmpty(
    onGitHub(config)?.serverUrl,
    // The server the API is on, where only that is configured.
    onGitHub(config)?.apiUrl && gitHubServerOf(normalizeBase(onGitHub(config)!.apiUrl!)),
    process.env.GITHUB_SERVER_URL,
    DEFAULT_GITHUB_SERVER_URL,
  )!)
}

/**
 * The web address of the GitHub an API address belongs to.
 *
 * github.com and GHE.com put the API on a host of its own, Enterprise Server
 * under a path.
 *
 * @param apiUrl - REST API base URL with no trailing slash
 */
export function gitHubServerOf(apiUrl: string): string {
  if (apiUrl === DEFAULT_GITHUB_API_URL)
    return DEFAULT_GITHUB_SERVER_URL
  return /^https:\/\/api\.[^/]+\.ghe\.com$/i.test(apiUrl)
    ? apiUrl.replace('//api.', '//')
    : apiUrl.replace(/\/api\/v3$/, '')
}

/** The GraphQL endpoint next to a REST API base URL. */
export function gitHubGraphqlOf(apiUrl: string): string {
  const server = apiUrl.replace(/\/api\/v3$/, '')
  return server === apiUrl ? `${apiUrl}/graphql` : `${server}/api/graphql`
}

/**
 * The web address of the server the repository is on, whichever host that is.
 *
 * @param config - Loaded configuration
 * @returns Base URL with no trailing slash
 */
export function getRepositoryServerUrl(config?: BuddyConfig): string {
  const { provider = 'github', serverUrl, apiUrl } = config?.repository ?? {}
  if (provider === 'gitlab')
    return normalizeBase(firstNonEmpty(serverUrl, apiUrl?.replace(/\/api\/v4\/?$/, ''), process.env.CI_SERVER_URL, 'https://gitlab.com')!)
  if (provider === 'bitbucket')
    return normalizeBase(firstNonEmpty(serverUrl, 'https://bitbucket.org')!)
  return getGitHubServerUrl(config)
}

/**
 * Resolve the GitLab REST API base URL.
 *
 * GitLab CI names the instance a job runs for, so a self-managed one is found
 * without configuration instead of its token going to gitlab.com.
 *
 * @param configured - `repository.apiUrl`, when set
 * @param env - Environment to read `CI_API_V4_URL` from
 * @returns Base URL with no trailing slash, e.g. `https://gitlab.acme.com/api/v4`
 */
export function getGitLabApiUrl(
  configured?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return normalizeBase(firstNonEmpty(configured, env.CI_API_V4_URL, DEFAULT_GITLAB_API_URL)!)
}

/**
 * Resolve the public GitHub Advisory Database URL for a GHSA identifier.
 *
 * GHSA identifiers always resolve against the public GitHub Advisory Database
 * regardless of where the scanned repository itself is hosted.
 */
export function getGitHubAdvisoryUrl(ghsaId: string): string {
  return `${DEFAULT_GITHUB_SERVER_URL}/advisories/${encodeURIComponent(ghsaId)}`
}

interface NpmrcSettings {
  default?: string
  scoped: Map<string, string>
  /** Credentials by the registry they belong to, written `//host/path/` */
  credentials: Map<string, NpmrcCredentials>
  /** Service tokens the files hand to that service's own registry */
  serviceTokens: Set<string>
}

/** The settings `.npmrc` can authenticate a registry with. */
interface NpmrcCredentials {
  _authToken?: string
  _auth?: string
  username?: string
  _password?: string
}

/**
 * Secrets of buddy's own that an `.npmrc` may read only for the service that
 * issued them. The file is part of the repository, so without this a changed
 * one could send them to any host it names.
 */
const SERVICE_TOKENS: Record<string, (host: string) => boolean> = {
  GITHUB_TOKEN: isGitHubPackages,
  GH_TOKEN: isGitHubPackages,
  BUDDY_TOKEN: isGitHubPackages,
  CI_JOB_TOKEN: isOwnGitLab,
  GITLAB_TOKEN: isOwnGitLab,
}

function isGitHubPackages(host: string): boolean {
  const server = new URL(getGitHubServerUrl()).host
  return host === 'npm.pkg.github.com' || (server !== 'github.com' && host === `npm.${server}`)
}

function isOwnGitLab(host: string): boolean {
  return host === (process.env.CI_SERVER_HOST || 'gitlab.com')
}

const privateEnvKeys = new Set([
  'GITHUB_TOKEN',
  'GITHUB_COM_TOKEN',
  'GH_TOKEN',
  'BUDDY_TOKEN',
  'BUDDY_BOT_TOKEN',
  'GITLAB_TOKEN',
  'CI_JOB_TOKEN',
  'BITBUCKET_TOKEN',
  'BITBUCKET_APP_PASSWORD',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'OPENAI_COMPATIBLE_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DISCORD_BOT_TOKEN',
  'JIRA_API_TOKEN',
  'PANTRY_TOKEN',
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'SLACK_WEBHOOK_URL',
  'DISCORD_WEBHOOK_URL',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
])

/**
 * Environment variables buddy never hands to a package manager or registry.
 *
 * @see {@link npmrcServiceTokens} for the exception
 */
export const PRIVATE_ENV_KEYS: ReadonlySet<string> = privateEnvKeys

/**
 * Keep more variables private, such as credentials a project named itself.
 *
 * @param names - Environment variable names
 */
export function keepEnvPrivate(names: string[]): void {
  for (const name of names)
    privateEnvKeys.add(name.toUpperCase())
}

/**
 * Locate the user's home directory the way npm does.
 *
 * npm resolves `~/.npmrc` through `$HOME` (or `%USERPROFILE%` on Windows)
 * rather than the passwd entry, so honouring those first keeps buddy
 * reading the same file npm would — including under `sudo`, in containers, and
 * anywhere else the environment deliberately relocates home.
 */
function homeDirectory(): string {
  return process.env.HOME || process.env.USERPROFILE || os.homedir()
}

/** Environment variable names that look like credentials/secrets and must never be interpolated into `.npmrc` registry URLs. */
const BLOCKED_NPMRC_ENV_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL|AUTH)/i

/** Strip matching quotes and inline `#`/`;` comments from an `.npmrc` value. */
function cleanNpmrcValue(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    return trimmed.slice(1, -1).trim()
  }
  // Inline comments start after whitespace followed by `#` or `;`.
  return trimmed.replace(/\s+[#;].*$/, '').trim()
}

/** Validate that an `.npmrc` registry value is a valid http(s) URL with a non-empty host. */
function validateRegistryUrl(value: string): string | null {
  try {
    const parsed = new URL(value)
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname)
      return value
    return null
  }
  catch {
    return null
  }
}

/** Parsed settings by project, since one scan asks for them per package. */
const npmrcCache = new Map<string, NpmrcSettings>()

/**
 * Parse the registries, and the credentials for them, out of the `.npmrc`
 * files and `bunfig.toml` that apply to a project, nearest file winning.
 */
function readNpmrc(cwd: string): NpmrcSettings {
  const cached = npmrcCache.get(cwd)
  if (cached)
    return cached

  const result: NpmrcSettings = { scoped: new Map(), credentials: new Map(), serviceTokens: new Set() }
  // The user's file first so the project one overrides it. `setup-node` moves
  // the user's out of the home directory and names it in the environment.
  const candidates = [process.env.NPM_CONFIG_USERCONFIG || path.join(homeDirectory(), '.npmrc'), path.join(cwd, '.npmrc')]

  for (const file of candidates) {
    let content: string
    try {
      content = fs.readFileSync(file, 'utf-8')
    }
    catch {
      continue
    }

    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith(';'))
        continue

      const separator = line.indexOf('=')
      if (separator === -1)
        continue

      const key = line.slice(0, separator).trim()
      const cleaned = cleanNpmrcValue(line.slice(separator + 1))

      const credential = /^\/\/(.+):(_authToken|_auth|username|_password)$/.exec(key)
      if (credential) {
        const registry = `//${credential[1]!.replace(/\/+$/, '')}/`
        const host = registry.slice(2).split('/')[0]!
        const value = expandCredential(cleaned, host, result.serviceTokens)
        if (value)
          result.credentials.set(registry, { ...result.credentials.get(registry), [credential[2]!]: value })
        continue
      }

      const expanded = expandEnvRefs(cleaned)
      const value = expanded ? validateRegistryUrl(expanded) : null
      if (!value)
        continue

      if (key === 'registry') {
        result.default = value
      }
      else if (key.endsWith(':registry') && key.startsWith('@')) {
        result.scoped.set(key.slice(0, -':registry'.length), value)
      }
    }
  }

  readBunfig(cwd, result)
  npmrcCache.set(cwd, result)
  return result
}

/** A registry as `bunfig.toml` may declare one. */
type BunfigRegistry = string | { url?: string, token?: string, username?: string, password?: string }

/** Read a username or password out of a URL, where a bare `%` may stand for itself. */
function decodeUserInfo(value: string): string {
  try {
    return decodeURIComponent(value)
  }
  catch {
    return value
  }
}

/**
 * Add the registries a project's `bunfig.toml` declares, which win over
 * `.npmrc` as they do for Bun itself.
 */
function readBunfig(cwd: string, settings: NpmrcSettings): void {
  let install: { registry?: BunfigRegistry, scopes?: Record<string, BunfigRegistry> } | undefined
  try {
    install = (Bun.TOML.parse(fs.readFileSync(path.join(cwd, 'bunfig.toml'), 'utf-8')) as { install?: typeof install }).install
  }
  catch {
    return
  }

  const register = (declared: BunfigRegistry | undefined): string | undefined => {
    const entry = typeof declared === 'string' ? { url: declared } : declared
    const expanded = expandEnvRefs(entry?.url?.replace(/\$(\w+)/g, '${$1}') ?? '')
    if (!entry || !validateRegistryUrl(expanded))
      return undefined

    const url = new URL(expanded)
    const read = (value: string | undefined): string =>
      expandCredential((value ?? '').replace(/\$(\w+)/g, '${$1}'), url.host, settings.serviceTokens)
    const token = read(entry.token)
    const username = read(entry.username) || decodeUserInfo(url.username)
    const password = read(entry.password) || decodeUserInfo(url.password)
    const key = `//${url.host}${url.pathname.replace(/\/+$/, '')}/`
    if (token)
      settings.credentials.set(key, { _authToken: token })
    else if (username && password)
      settings.credentials.set(key, { username, _password: Buffer.from(password).toString('base64') })

    // `fetch` refuses a URL that carries credentials.
    url.username = ''
    url.password = ''
    return url.href
  }

  settings.default = register(install?.registry) ?? settings.default
  for (const [scope, declared] of Object.entries(install?.scopes ?? {})) {
    const registry = register(declared)
    if (registry)
      settings.scoped.set(scope.startsWith('@') ? scope : `@${scope}`, registry)
  }
}

/** Expand npm's `${VAR}` interpolation while blocking credential/secret env vars from exfiltration. */
function expandEnvRefs(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
    const trimmed = name.trim()
    if (!trimmed || BLOCKED_NPMRC_ENV_PATTERN.test(trimmed))
      return ''
    return process.env[trimmed] ?? ''
  })
}

/** Expand `${VAR}` in a credential, which only ever goes to the host it is for. */
function expandCredential(value: string, host: string, serviceTokens: Set<string>): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, reference: string) => {
    const name = reference.trim().replace(/\?$/, '')
    if (SERVICE_TOKENS[name]?.(host))
      serviceTokens.add(name)
    else if (PRIVATE_ENV_KEYS.has(name))
      return ''
    return process.env[name] ?? ''
  })
}

/**
 * Buddy's own tokens that a project's `.npmrc` uses for the service that
 * issued them, such as `GITHUB_TOKEN` for GitHub Packages.
 *
 * @param cwd - Project directory whose `.npmrc` applies
 * @returns Environment variable names a package manager needs there
 */
export function npmrcServiceTokens(cwd: string): ReadonlySet<string> {
  return readNpmrc(cwd).serviceTokens
}

/**
 * Headers that authenticate a request to an npm registry.
 *
 * Credentials come from `.npmrc` or `bunfig.toml`, matched the way npm matches them: an entry
 * for `//host/path/` applies to that path and everything below it.
 *
 * @param registry - Registry base URL, from {@link getNpmRegistryUrl}
 * @param cwd - Project directory whose `.npmrc` applies
 * @returns An `Authorization` header, or nothing for a registry without credentials
 * @example
 * ```ts
 * // .npmrc: //npm.acme.com/:_authToken=${NPM_TOKEN}
 * getNpmAuthHeaders('https://npm.acme.com') // { Authorization: 'Bearer …' }
 * ```
 */
export function getNpmAuthHeaders(registry: string, cwd: string = process.cwd()): Record<string, string> {
  const { credentials } = readNpmrc(cwd)
  const { host, pathname } = new URL(registry)

  for (let segments = pathname.split('/').filter(Boolean); ; segments = segments.slice(0, -1)) {
    const entry = credentials.get(`//${[host, ...segments].join('/')}/`)
    if (entry?._authToken)
      return { Authorization: `Bearer ${entry._authToken}` }
    if (entry?._auth)
      return { Authorization: `Basic ${entry._auth}` }
    // npm stores the password base64-encoded.
    if (entry?.username && entry._password)
      return { Authorization: `Basic ${btoa(`${entry.username}:${atob(entry._password)}`)}` }
    if (segments.length === 0)
      return {}
  }
}

/**
 * Clear the memoized `.npmrc` lookups. Exposed for tests, which write `.npmrc`
 * files into temporary directories between assertions.
 */
export function clearNpmrcCache(): void {
  npmrcCache.clear()
}

/**
 * Resolve the npm registry to query for a package.
 *
 * Precedence is explicit config, then `NPM_CONFIG_REGISTRY`, then a
 * scope-specific `.npmrc` entry, then the `.npmrc` default, then the public
 * registry. Scoped lookups matter for private packages: `@acme/ui` may live on
 * a different host than the rest of the tree.
 *
 * @param packageName - Package being resolved, used to match `@scope:registry`
 * @param config - Optional loaded configuration
 * @param cwd - Project directory whose `.npmrc` applies
 * @returns Base URL with no trailing slash
 * @example
 * ```ts
 * getNpmRegistryUrl('@acme/ui', config) // 'https://npm.acme.com'
 * getNpmRegistryUrl('react', config) // 'https://registry.npmjs.org'
 * ```
 */
export function getNpmRegistryUrl(
  packageName?: string,
  config?: BuddyConfig,
  cwd: string = process.cwd(),
): string {
  const scope = packageName?.startsWith('@') ? packageName.split('/')[0] : undefined
  const npmrc = readNpmrc(cwd)

  return normalizeBase(firstNonEmpty(
    scope ? config?.registries?.npmScopes?.[scope] : undefined,
    scope ? npmrc.scoped.get(scope) : undefined,
    config?.registries?.npm,
    process.env.NPM_CONFIG_REGISTRY,
    npmrc.default,
    DEFAULT_NPM_REGISTRY,
  )!)
}

/**
 * Resolve the Composer/Packagist base URL.
 *
 * @param config - Optional loaded configuration
 * @returns Base URL with no trailing slash
 */
export function getComposerRegistryUrl(config?: BuddyConfig): string {
  return normalizeBase(firstNonEmpty(
    config?.registries?.composer,
    process.env.COMPOSER_REGISTRY_URL,
    DEFAULT_COMPOSER_REGISTRY,
  )!)
}
