import type { Logger } from '../utils/logger'
import process from 'node:process'
import { getGitHubPackagesToken } from '../utils/github-auth'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'

/** An image reference, broken into the parts the registry API needs. */
export interface ImageRef {
  /** Registry host, e.g. `ghcr.io`; `docker.io` when none was written */
  registry: string
  /** Full repository path, e.g. `library/alpine` or `stacksjs/buddy` */
  repository: string
  /** Tag, or `latest` when none was written */
  tag: string
  /** Digest, when the reference was pinned with `@sha256:…` */
  digest?: string
}

/** Credentials for one registry host. */
export interface RegistryAuth {
  username?: string
  /** Environment variable holding the password — never the secret itself */
  passwordEnv?: string
  /** Environment variable holding a pre-issued bearer token */
  tokenEnv?: string
}

/** Per-host docker registry credentials, keyed by host. */
export type DockerRegistryConfig = Record<string, RegistryAuth>

/** Every manifest form a tag may resolve to. */
const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

/** The parts of an image index or manifest that lead to its configuration. */
interface ImageManifest {
  manifests?: Array<{ digest: string, platform?: { os?: string, architecture?: string } }>
  config?: { digest?: string }
}

/** The parts of an image's configuration that say where it comes from. */
interface ImageConfiguration {
  created?: string
  config?: { Labels?: Record<string, string> | null }
}

/** Docker Hub's API host, which is not the name written in an image ref. */
const DOCKER_HUB_API = 'registry-1.docker.io'

/**
 * Parse an image reference.
 *
 * Follows Docker's own rules, which are less obvious than they look: the first
 * path segment is a registry only if it contains a dot, a colon, or is exactly
 * `localhost`. Otherwise `alpine/git` is a Docker Hub org, not the host
 * `alpine` — and treating it as a host would send credentials to a machine
 * that does not exist.
 *
 * @param image - Reference such as `ghcr.io/org/app:1.2.3`
 * @returns The parsed reference
 * @example
 * ```ts
 * parseImageRef('alpine:3.19')
 * // { registry: 'docker.io', repository: 'library/alpine', tag: '3.19' }
 * ```
 */
export function parseImageRef(image: string): ImageRef {
  let remainder = image.trim()
  let digest: string | undefined

  const digestAt = remainder.indexOf('@')
  if (digestAt !== -1) {
    digest = remainder.slice(digestAt + 1)
    remainder = remainder.slice(0, digestAt)
  }

  const slash = remainder.indexOf('/')
  const first = slash === -1 ? '' : remainder.slice(0, slash)
  const looksLikeHost = first === 'localhost' || first.includes('.') || first.includes(':')

  const rawRegistry = (looksLikeHost ? first : 'docker.io').toLowerCase()
  const registry = rawRegistry === 'index.docker.io' || rawRegistry === 'registry.hub.docker.com' || rawRegistry === DOCKER_HUB_API
    ? 'docker.io'
    : rawRegistry
  let path = looksLikeHost ? remainder.slice(slash + 1) : remainder

  // The tag separator is the last colon *after* the last slash — a registry
  // host may carry a port, and that colon is not a tag.
  let tag = digest ? '' : 'latest'
  const lastSlash = path.lastIndexOf('/')
  const colon = path.indexOf(':', lastSlash + 1)
  if (colon !== -1) {
    tag = path.slice(colon + 1)
    path = path.slice(0, colon)
  }

  // Docker Hub official images live under `library/`, which is elided when
  // written but required by the API.
  const repository = registry === 'docker.io' && !path.includes('/') ? `library/${path}` : path

  return { registry, repository, tag, ...(digest ? { digest } : {}) }
}

/**
 * An image's page on Docker Hub.
 *
 * @param name - Image name, without a tag
 * @returns The page, or null for an image from another registry
 */
export function imageHomepage(name: string): string | null {
  const { registry, repository } = parseImageRef(name)
  if (registry !== 'docker.io')
    return null
  return repository.startsWith('library/')
    ? `https://hub.docker.com/_/${encodeURIComponent(repository.slice('library/'.length))}`
    : `https://hub.docker.com/r/${repository}`
}

/** Render a reference back to the string a Dockerfile would contain. */
export function formatImageRef(ref: ImageRef): string {
  const path = ref.registry === 'docker.io'
    ? ref.repository.replace(/^library\//, '')
    : `${ref.registry}/${ref.repository}`

  if (ref.digest)
    return ref.tag ? `${path}:${ref.tag}@${ref.digest}` : `${path}@${ref.digest}`
  return `${path}:${ref.tag}`
}

/** The API host to talk to for a registry name. */
export function apiHostFor(registry: string): string {
  return registry === 'docker.io' ? DOCKER_HUB_API : registry
}

/**
 * Resolve credentials for a host.
 *
 * GHCR is special-cased to fall back to the ambient GitHub token, which makes
 * private-package updates work in Actions with no configuration at all — the
 * token is already there and already scoped correctly.
 *
 * @param registry - Registry host
 * @param config - Configured per-host credentials
 * @param env - Environment to read secrets from
 * @returns A basic-auth pair or bearer token, or null when anonymous
 */
export function resolveCredentials(
  registry: string,
  config: DockerRegistryConfig | undefined,
  env: Record<string, string | undefined> = process.env,
): { username: string, password: string } | { token: string } | null {
  const auth = config?.[registry]

  if (auth?.tokenEnv) {
    const token = env[auth.tokenEnv]?.trim()
    if (token)
      return { token }
  }

  if (auth?.username && auth.passwordEnv) {
    const password = env[auth.passwordEnv]?.trim()
    if (password)
      return { username: auth.username, password }
  }

  if (registry === 'ghcr.io') {
    const token = getGitHubPackagesToken(env)
    // GHCR accepts the token as the password with any username.
    if (token)
      return { username: 'buddy', password: token }
  }

  if (registry === 'docker.io') {
    const username = env.DOCKERHUB_USERNAME?.trim()
    const token = env.DOCKERHUB_TOKEN?.trim() || env.DOCKER_TOKEN?.trim()
    // Docker Hub's auth endpoint rejects Basic auth unless the username matches
    // the PAT owner, so only send Basic credentials when both are provided.
    if (username && token)
      return { username, password: token }
  }

  return null
}

/** A parsed `WWW-Authenticate: Bearer …` challenge. */
export interface AuthChallenge {
  realm: string
  service?: string
  scope?: string
}

/**
 * Parse a registry's bearer challenge.
 *
 * This one function is what unlocks GHCR, Quay, GCR and most private
 * registries: they all answer an anonymous request with a 401 naming where to
 * get a token, and honouring it is the whole of the standard flow.
 *
 * @param header - The `WWW-Authenticate` header value
 * @returns The challenge, or null when it is not a bearer challenge
 */
export function parseAuthChallenge(header: string | null): AuthChallenge | null {
  if (!header)
    return null

  // Extract only the Bearer challenge segment so multi-scheme headers
  // (`Basic realm="x", Bearer realm="y"` or `Bearer realm="y", Basic realm="x"`)
  // do not overwrite Bearer params with another scheme's params.
  const bearerMatch = /(?:^|,\s*)bearer\s+([\s\S]*)/i.exec(header.trim())
  if (!bearerMatch)
    return null

  let body = bearerMatch[1]
  // Stop before a subsequent auth scheme token (e.g. `, Basic ...` or `, Digest ...`).
  const nextScheme = /,\s*(?:basic|digest|negotiate|ntlm)\b/i.exec(body)
  if (nextScheme)
    body = body.slice(0, nextScheme.index)

  const params: Record<string, string> = {}
  for (const match of body.matchAll(/(\w+)=(?:\u0022([^\u0022]*)\u0022|([^\s,]+))/g))
    params[match[1].toLowerCase()] = match[2] ?? match[3] ?? ''

  return params.realm
    ? {
        realm: params.realm,
        ...(params.service ? { service: params.service } : {}),
        ...(params.scope ? { scope: params.scope } : {}),
      }
    : null
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === '0.0.0.0'
    || host === '::1'
    || host === '::'
    || /^127\./.test(host)
    || /^10\./.test(host)
    || /^192\.168\./.test(host)
    || /^169\.254\./.test(host)
    || /^172\.(?:1[6-9]|2\d|3[01])\./.test(host)
    || /^(?:fc|fd)[0-9a-f]{2}:/i.test(host)
    || /^fe[89ab][0-9a-f]:/i.test(host)
    || /^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(host)
  )
}

function isRealmTrustedForCredentials(realmHost: string, registry: string): boolean {
  const r = realmHost.toLowerCase()
  const regHost = apiHostFor(registry).toLowerCase().replace(/:\d+$/, '')
  const origReg = registry.toLowerCase().replace(/:\d+$/, '')
  if (r === regHost || r === origReg)
    return true
  if (origReg === 'docker.io' && (r === 'auth.docker.io' || r.endsWith('.docker.io')))
    return true
  const regParts = origReg.split('.')
  if (regParts.length >= 2) {
    const baseDomain = regParts.slice(-2).join('.')
    if (r === baseDomain || r.endsWith(`.${baseDomain}`))
      return true
  }
  return false
}

/** Build the token-endpoint URL for a challenge, rejecting SSRF targets. */
export function tokenUrlFor(challenge: AuthChallenge, repository: string, registry?: string): string {
  const url = new URL(challenge.realm)
  const regHost = registry ? registry.toLowerCase().replace(/:\d+$/, '') : ''
  const registryIsLocal = regHost === 'localhost' || regHost === '127.0.0.1'

  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && registryIsLocal && isPrivateOrLoopbackHost(url.hostname)))
    throw new Error(`Refusing non-HTTPS auth realm: ${url.protocol}`)
  if (!registryIsLocal && isPrivateOrLoopbackHost(url.hostname))
    throw new Error(`Refusing private/loopback auth realm host: ${url.hostname}`)

  if (challenge.service)
    url.searchParams.set('service', challenge.service)
  url.searchParams.set('scope', challenge.scope ?? `repository:${repository}:pull`)
  return url.toString()
}

/** Options shared by the client's requests. */
export interface OciClientOptions {
  registries?: DockerRegistryConfig
  env?: Record<string, string | undefined>
  logger?: Logger
  /** Pages of tags to walk before giving up */
  maxPages?: number
}

/**
 * A client for any OCI-compliant registry.
 *
 * Implements the standard distribution flow — anonymous request, bearer
 * challenge, token exchange, retry — rather than one vendor's bespoke API.
 * That is what makes GHCR, Quay, GCR, Artifact Registry and self-hosted
 * registries work without a per-vendor branch.
 *
 * @example
 * ```ts
 * const client = new OciClient({ registries: config.registries?.docker })
 * const tags = await client.listTags(parseImageRef('ghcr.io/org/app:1.0.0'))
 * ```
 */
export class OciClient {
  private readonly logger: Logger
  private readonly tokens = new Map<string, string>()

  constructor(private readonly options: OciClientOptions = {}) {
    this.logger = options.logger ?? getDefaultLogger()
  }

  /**
   * List a repository's tags.
   *
   * @param ref - The image whose repository to list
   * @returns Every tag found, or null when the repository could not be read,
   * which is not the same as having nothing newer
   */
  async listTags(ref: ImageRef): Promise<string[] | null> {
    const host = apiHostFor(ref.registry)
    const maxPages = this.options.maxPages ?? 20
    const tags: string[] = []

    const seenUrls = new Set<string>()
    let url: string | null = `https://${host}/v2/${ref.repository}/tags/list?n=1000`

    for (let page = 0; page < maxPages && url; page++) {
      if (seenUrls.has(url))
        break
      seenUrls.add(url)

      const response = await this.authorizedFetch(url, ref)
      if (!response?.ok) {
        this.logger.debug(`Could not list tags for ${ref.repository} on ${ref.registry}: ${response?.status ?? 'no response'}`)
        if (page === 0)
          return null
        break
      }

      const body = await response.json().catch(() => null) as { tags?: string[] } | null
      if (Array.isArray(body?.tags))
        tags.push(...body.tags)

      url = nextPageUrl(response.headers.get('link'), host)
    }

    return tags
  }

  /**
   * Resolve a tag to its manifest digest.
   *
   * Needed to update a digest-pinned reference: moving the tag without moving
   * the digest would leave the old image running while the file claims
   * otherwise, which is worse than not updating at all.
   *
   * @param ref - The image, with the tag to resolve
   * @returns The digest, or null when it cannot be resolved
   */
  async resolveDigest(ref: ImageRef): Promise<string | null> {
    const host = apiHostFor(ref.registry)
    const target = ref.tag || ref.digest
    if (!target)
      return null
    const url = `https://${host}/v2/${ref.repository}/manifests/${encodeURIComponent(target)}`
    const acceptHeaders = { Accept: MANIFEST_TYPES }

    const response = await this.authorizedFetch(url, ref, {
      method: 'HEAD',
      headers: acceptHeaders,
    })

    if (response?.ok) {
      const digest = response.headers.get('docker-content-digest')
      if (digest)
        return digest
    }

    // Fall back to GET if a registry rejects HEAD (405) or omits the digest header on HEAD.
    if (!response || response.status === 405 || response.ok) {
      const getResponse = await this.authorizedFetch(url, ref, {
        method: 'GET',
        headers: acceptHeaders,
      })
      if (getResponse?.ok)
        return getResponse.headers.get('docker-content-digest')
    }

    return null
  }

  /**
   * When an image was built.
   *
   * @param ref - The image, with the tag to inspect
   * @returns The build date, or null when the registry does not serve one or
   * the image was built reproducibly with a placeholder in its place
   */
  async createdAt(ref: ImageRef): Promise<Date | null> {
    const created = new Date((await this.configurationOf(ref))?.created ?? '')
    // Docker itself dates from 2013; anything older is a zeroed timestamp.
    return created.getUTCFullYear() >= 2013 ? created : null
  }

  /**
   * The repository an image says it was built from.
   *
   * @param ref - The image, with the tag to inspect
   * @returns Its `org.opencontainers.image.source` label, or null without one
   */
  async sourceOf(ref: ImageRef): Promise<string | null> {
    return (await this.configurationOf(ref))?.config?.Labels?.['org.opencontainers.image.source'] ?? null
  }

  /**
   * An image's own configuration, which every OCI registry serves, unlike one
   * vendor's tag API.
   */
  private async configurationOf(ref: ImageRef): Promise<ImageConfiguration | null> {
    const base = `https://${apiHostFor(ref.registry)}/v2/${ref.repository}`
    const read = async <T>(path: string): Promise<T | null> => {
      const response = await this.authorizedFetch(`${base}/${path}`, ref, { headers: { Accept: MANIFEST_TYPES } })
      return response?.ok ? await response.json().catch(() => null) as T | null : null
    }

    let manifest = await read<ImageManifest>(`manifests/${encodeURIComponent(ref.tag || ref.digest || 'latest')}`)
    if (manifest?.manifests) {
      // Attestations sit beside the platforms, marked `unknown`.
      const platforms = manifest.manifests.filter(entry => entry.platform?.os !== 'unknown')
      const digest = (platforms.find(entry => entry.platform?.architecture === 'amd64') ?? platforms[0])?.digest
      manifest = digest ? await read<ImageManifest>(`manifests/${digest}`) : null
    }
    if (!manifest?.config?.digest)
      return null

    return read<ImageConfiguration>(`blobs/${manifest.config.digest}`)
  }

  /** Fetch with the bearer/basic dance: try, honour a challenge, refresh expired token once. */
  private async authorizedFetch(
    url: string,
    ref: ImageRef,
    init: { method?: string, headers?: Record<string, string> } = {},
  ): Promise<Response | null> {
    const key = cacheKey(ref)
    const headers: Record<string, string> = { 'User-Agent': 'buddy', ...init.headers }
    const cached = this.tokens.get(key)
    if (cached)
      headers.Authorization = `Bearer ${cached}`

    const request = (): Promise<Response | null> =>
      fetchWithTimeout(url, { ...init, headers }).catch(() => null)

    let response = await request()
    if (response?.status !== 401)
      return response

    // If a cached token expired mid-run, evict it so we can re-authenticate once.
    if (cached !== undefined) {
      this.tokens.delete(key)
      delete headers.Authorization
    }

    const wwwAuth = response.headers.get('www-authenticate')
    const challenge = parseAuthChallenge(wwwAuth)
    if (challenge) {
      const token = await this.fetchToken(challenge, ref)
      if (!token)
        return response

      this.tokens.set(key, token)
      headers.Authorization = `Bearer ${token}`
      return await request()
    }

    // Handle HTTP Basic challenges directly for registries that skip bearer tokens.
    if (wwwAuth?.trim().toLowerCase().startsWith('basic')) {
      const credentials = resolveCredentials(ref.registry, this.options.registries, this.options.env)
      if (credentials && 'username' in credentials) {
        const encoded = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')
        headers.Authorization = `Basic ${encoded}`
        return await request()
      }
    }

    return response
  }

  /** Exchange credentials (or nothing) for a pull token. */
  private async fetchToken(challenge: AuthChallenge, ref: ImageRef): Promise<string | null> {
    const credentials = resolveCredentials(ref.registry, this.options.registries, this.options.env)

    // A pre-issued token needs no exchange.
    if (credentials && 'token' in credentials)
      return credentials.token

    let tokenUrl: string
    let realmHost: string
    try {
      tokenUrl = tokenUrlFor(challenge, ref.repository, ref.registry)
      realmHost = new URL(tokenUrl).hostname
    }
    catch {
      this.logger.debug(`Invalid or untrusted auth realm URL for ${ref.registry}/${ref.repository}: ${challenge.realm}`)
      return null
    }

    const headers: Record<string, string> = { 'User-Agent': 'buddy' }
    if (credentials && isRealmTrustedForCredentials(realmHost, ref.registry)) {
      const encoded = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')
      headers.Authorization = `Basic ${encoded}`
    }

    let response = await fetchWithTimeout(tokenUrl, { headers, redirect: 'error' })
      .catch(() => null)

    // If authenticated token exchange returns 401 (e.g. stale creds on a public repo),
    // fall back to an anonymous pull token request.
    if (response?.status === 401 && headers.Authorization) {
      response = await fetchWithTimeout(tokenUrl, {
        headers: { 'User-Agent': 'buddy' },
        redirect: 'error',
      }).catch(() => null)
    }

    if (!response?.ok) {
      this.logger.debug(`Token exchange failed for ${ref.registry}/${ref.repository}: ${response?.status ?? 'no response'}`)
      return null
    }

    const body = await response.json().catch(() => null) as { token?: string, access_token?: string } | null
    return body?.token ?? body?.access_token ?? null
  }
}

/** Tokens are per repository, since a pull scope names one. */
function cacheKey(ref: ImageRef): string {
  return `${ref.registry}/${ref.repository}`
}

/** Follow a `Link: <…>; rel="next"` header, strictly enforcing same-origin HTTPS. */
export function nextPageUrl(link: string | null, host: string): string | null {
  if (!link)
    return null

  const normalizedHost = host.toLowerCase()
  for (const match of link.matchAll(/<([^>]+)>([^<]*?)(?:,|$)/g)) {
    if (!/;\s*rel\s*=\s*(?:\u0022next\u0022|next)(?:\s*;|\s*$)/i.test(match[2]))
      continue

    try {
      const resolved = new URL(match[1].trim(), `https://${host}`)
      if (resolved.protocol !== 'https:' || resolved.host.toLowerCase() !== normalizedHost)
        return null
      return resolved.toString()
    }
    catch {
      return null
    }
  }

  return null
}
