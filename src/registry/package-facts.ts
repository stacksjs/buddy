import type { BuddyConfig } from '../types'
import { AsyncMemo } from '../utils/concurrency'
import { fetchWithTimeout } from '../utils/http'
import { getComposerRegistryUrl, getNpmAuthHeaders, getNpmRegistryUrl } from '../utils/endpoints'

/** What a registry says about one published version. */
export interface PackageFacts {
  /** SPDX expression, or whatever the author wrote; absent when undeclared */
  license?: string
  /** Whether the maintainers have deprecated or abandoned it */
  deprecated: boolean
  /** Where its code is, for the ecosystems read from deps.dev */
  sourceRepository?: string
}

/** Identifies one published version. */
export interface PackageVersion {
  name: string
  version: string
  /** OSV ecosystem name, such as `npm` or `crates.io` */
  ecosystem: string
}

type NpmLicense = string | { type?: string }

interface NpmVersionDocument {
  license?: NpmLicense
  licenses?: NpmLicense[]
  deprecated?: string | boolean
}

interface PackagistDocument {
  package?: {
    /** `true`, or the name of the suggested replacement */
    abandoned?: string | boolean
    versions?: Record<string, { license?: string[] }>
  }
}

interface DepsDevDocument {
  licenses?: string[]
  isDeprecated?: boolean
  links?: Array<{ label?: string, url?: string }>
}

/** Ecosystems whose facts come from deps.dev, and what it calls them. */
const DEPS_DEV_SYSTEMS: Record<string, string> = {
  'PyPI': 'pypi',
  'crates.io': 'cargo',
  'Go': 'go',
  'RubyGems': 'rubygems',
}

/**
 * Looks up the license and deprecation status of exact package versions.
 *
 * npm and Composer packages are read from the registry the project is
 * configured to use, so private packages resolve. The other ecosystems are read
 * from [deps.dev](https://deps.dev), which serves all of them in one shape.
 */
export class PackageFactsService {
  private readonly npm = new AsyncMemo<NpmVersionDocument | null>()
  private readonly packagist = new AsyncMemo<PackagistDocument | null>()
  private readonly depsDev = new AsyncMemo<DepsDevDocument | null>()

  /**
   * @param config - Configuration naming private registries
   * @param projectPath - Project whose `.npmrc` applies
   */
  constructor(
    private readonly config?: BuddyConfig,
    private readonly projectPath: string = process.cwd(),
  ) {}

  /**
   * Look up one version.
   *
   * @param target - The version to describe
   * @returns Its facts, or null when no registry knows the version
   * @throws When a registry could not answer, which is not the same as the
   * package having no license
   */
  async lookup(target: PackageVersion): Promise<PackageFacts | null> {
    if (target.ecosystem === 'npm')
      return this.lookupNpm(target)
    if (target.ecosystem === 'Packagist')
      return this.lookupPackagist(target)

    const system = DEPS_DEV_SYSTEMS[target.ecosystem]
    return system ? this.lookupDepsDev(system, target) : null
  }

  private async lookupNpm({ name, version }: PackageVersion): Promise<PackageFacts | null> {
    const registry = getNpmRegistryUrl(name, this.config, this.projectPath)
    const packageUrl = `${registry}/${encodeURIComponent(name).replace('%40', '@')}`
    const headers = getNpmAuthHeaders(registry, this.projectPath)

    const document = await this.npm.get(`${name}@${version}`, async () => {
      const single = await fetchDocument<NpmVersionDocument>(`${packageUrl}/${encodeURIComponent(version)}`, headers)
      if (single)
        return single
      // Not every private registry serves single versions; all of them serve
      // the package document.
      const full = await fetchDocument<{ versions?: Record<string, NpmVersionDocument> }>(packageUrl, headers)
      return full?.versions?.[version] ?? null
    })
    if (!document)
      return null

    // `licenses` is the pre-SPDX array form, documented as a choice.
    const license = licenseName(document.license)
      ?? joinLicenses((document.licenses ?? []).map(licenseName), 'OR')

    return { ...(license ? { license } : {}), deprecated: Boolean(document.deprecated) }
  }

  private async lookupPackagist({ name, version }: PackageVersion): Promise<PackageFacts | null> {
    const document = await this.packagist.get(name, () =>
      fetchDocument<PackagistDocument>(`${getComposerRegistryUrl(this.config)}/packages/${name}.json`))

    // A tag may or may not carry the `v` its lock entry does.
    const versions = document?.package?.versions ?? {}
    const bare = version.replace(/^v/i, '')
    const published = versions[version] ?? versions[bare] ?? versions[`v${bare}`]
    if (!published)
      return null

    // Composer defines a license array as a choice between them.
    const license = joinLicenses(published.license ?? [], 'OR')
    return { ...(license ? { license } : {}), deprecated: Boolean(document?.package?.abandoned) }
  }

  private async lookupDepsDev(system: string, { name, version }: PackageVersion): Promise<PackageFacts | null> {
    // Go tags carry a `v`, and a `+incompatible` suffix for v2+ releases that
    // predate modules. Lockfile parsing strips both for OSV.
    const bare = version.replace(/^v/, '')
    const tags = system === 'go' ? [`v${bare}`, `v${bare}+incompatible`] : [version]
    const base = `https://api.deps.dev/v3/systems/${system}/packages/${encodeURIComponent(name)}/versions`

    let document: DepsDevDocument | null = null
    for (const tag of tags) {
      const url = `${base}/${encodeURIComponent(tag)}`
      document ??= await this.depsDev.get(url, () => fetchDocument<DepsDevDocument>(url))
    }
    if (!document)
      return null

    // deps.dev lists every license that governs the package, so all apply.
    const license = joinLicenses(document.licenses ?? [], 'AND')
    const sourceRepository = document.links?.find(link => link.label === 'SOURCE_REPO')?.url
    return {
      ...(license ? { license } : {}),
      deprecated: document.isDeprecated === true,
      ...(sourceRepository ? { sourceRepository } : {}),
    }
  }
}

function licenseName(license: NpmLicense | undefined): string | undefined {
  return typeof license === 'string' ? license : license?.type
}

/** Combine licenses into one expression, keeping compound entries intact. */
function joinLicenses(licenses: Array<string | undefined>, operator: 'AND' | 'OR'): string | undefined {
  const known = licenses.filter((license): license is string => Boolean(license))
  if (known.length <= 1)
    return known[0]
  return known.map(license => /\s/.test(license) ? `(${license})` : license).join(` ${operator} `)
}

async function fetchDocument<T>(url: string, headers: Record<string, string> = {}): Promise<T | null> {
  const response = await fetchWithTimeout(url, {
    headers: { ...headers, 'User-Agent': 'buddy', 'Accept': 'application/json' },
  })
  if (response.status === 404 || response.status === 410)
    return null
  if (!response.ok)
    throw new Error(`${new URL(url).host} answered ${response.status}`)
  return await response.json() as T
}
