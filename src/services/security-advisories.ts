import type { Dependency, PackageUpdate, SecurityAdvisory, VulnerabilitySeverity } from '../types'
import type { Logger } from '../utils/logger'
import { compareNumeric } from '../ecosystems/shared'
import { AsyncMemo, chunk, mapWithConcurrency } from '../utils/concurrency'
import { getGitHubAdvisoryUrl } from '../utils/endpoints'
import { formatError } from '../utils/errors'
import { fetchWithTimeout } from '../utils/http'

const OSV_API = 'https://api.osv.dev'

/** OSV caps `querybatch` at 1000 queries per request. */
const BATCH_SIZE = 1000

/** Severity ordering, used for both comparison and normalization. */
const SEVERITY_ORDER: Record<VulnerabilitySeverity, number> = {
  low: 0,
  moderate: 1,
  high: 2,
  critical: 3,
}

/**
 * Map a buddy dependency type onto an OSV ecosystem identifier.
 *
 * Returns `null` for dependency kinds OSV does not index (GitHub Actions,
 * Docker images, pkgx packages) so callers can skip them without a request.
 */
export function toOsvEcosystem(dependencyType: Dependency['type']): string | null {
  switch (dependencyType) {
    case 'dependencies':
    case 'devDependencies':
    case 'peerDependencies':
    case 'optionalDependencies':
    case 'catalog':
      return 'npm'
    case 'require':
    case 'require-dev':
      return 'Packagist'
    case 'python':
      return 'PyPI'
    case 'rust':
      return 'crates.io'
    case 'go':
      return 'Go'
    case 'ruby':
      return 'RubyGems'
    case 'github-actions':
      // OSV carries GitHub Actions advisories, and an action runs with the
      // workflow's credentials — a compromised one is a repository compromise,
      // which makes this the least optional ecosystem to cover.
      return 'GitHub Actions'
    default:
      return null
  }
}

interface OsvBatchResponse {
  results?: Array<{ vulns?: Array<{ id: string }>, next_page_token?: string }>
}

/** Raised when a strict advisory lookup could not check every package. */
export class AdvisoryLookupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AdvisoryLookupError'
  }
}

interface OsvVulnerability {
  id: string
  withdrawn?: string
  published?: string
  modified?: string
  aliases?: string[]
  summary?: string
  details?: string
  severity?: Array<{ type?: string, score?: string }>
  database_specific?: {
    severity?: string
    cwe_ids?: string[]
  }
  affected?: Array<{
    package?: { name?: string, ecosystem?: string }
    ranges?: Array<{ type?: string, events?: Array<{ introduced?: string, fixed?: string, last_affected?: string }> }>
  }>
}

/**
 * Compute the official FIRST.org CVSS v3.0 / v3.1 base score (0.0 - 10.0)
 * from a standard vector string such as `CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N`.
 */
export function calculateCvss3BaseScore(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector))
    return null

  const metrics: Record<string, string> = {}
  for (const part of vector.split('/').slice(1)) {
    const idx = part.indexOf(':')
    if (idx > 0)
      metrics[part.slice(0, idx)] = part.slice(idx + 1)
  }

  const avMap: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }
  const acMap: Record<string, number> = { L: 0.77, H: 0.44 }
  const uiMap: Record<string, number> = { N: 0.85, R: 0.62 }
  const ciaMap: Record<string, number> = { H: 0.56, L: 0.22, N: 0 }

  const av = avMap[metrics.AV]
  const ac = acMap[metrics.AC]
  const ui = uiMap[metrics.UI]
  const scope = metrics.S
  const c = ciaMap[metrics.C]
  const i = ciaMap[metrics.I]
  const a = ciaMap[metrics.A]

  if (av === undefined || ac === undefined || ui === undefined || (scope !== 'U' && scope !== 'C') || c === undefined || i === undefined || a === undefined)
    return null

  const prMap = scope === 'C'
    ? { N: 0.85, L: 0.68, H: 0.5 }
    : { N: 0.85, L: 0.62, H: 0.27 }
  const pr = prMap[metrics.PR as keyof typeof prMap]
  if (pr === undefined)
    return null

  const iss = 1 - (1 - c) * (1 - i) * (1 - a)
  const impact = scope === 'U'
    ? 6.42 * iss
    : 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15

  if (impact <= 0)
    return 0

  const exploitability = 8.22 * av * ac * pr * ui
  const raw = scope === 'U'
    ? Math.min(impact + exploitability, 10)
    : Math.min(1.08 * (impact + exploitability), 10)

  // Official CVSS v3.1 Roundup function (round up to 1 decimal place)
  const intInput = Math.round(raw * 100000)
  if ((intInput % 10000) === 0)
    return intInput / 100000
  return (Math.floor(intInput / 10000) + 1) / 10
}

/**
 * Extract numeric CVSS score and vector from an OSV record.
 */
export function extractCvss(vuln: OsvVulnerability): { score?: number, vector?: string } {
  // Prefer CVSS v3.x when both v4 and v3 entries are present, since we compute
  // exact FIRST.org CVSS v3.0/v3.1 base scores from the vector.
  const entry = vuln.severity?.find(item => item.type === 'CVSS_V3' && item.score)
    ?? vuln.severity?.find(item => item.type?.startsWith('CVSS') && item.score)
  if (!entry?.score)
    return {}

  const raw = entry.score.trim()
  const direct = Number(raw)
  if (Number.isFinite(direct) && direct >= 0 && direct <= 10)
    return { score: Math.round(direct * 10) / 10 }

  const computed = calculateCvss3BaseScore(raw)
  if (computed !== null)
    return { score: computed, vector: raw }

  const trailing = raw.match(/\/([0-9](?:\.[0-9])?)$/)
  if (trailing) {
    const parsed = Number(trailing[1])
    if (Number.isFinite(parsed))
      return { score: parsed, vector: raw }
  }

  return { vector: raw }
}

/**
 * Normalize the several severity encodings OSV records carry into buddy's
 * four-level scale.
 *
 * GitHub-sourced records expose a plain word under `database_specific`; others
 * only carry a CVSS vector, which is bucketed by its base score band. Records
 * with neither are treated as `moderate` — reporting them is more useful than
 * dropping them, and understating a real advisory is worse than overstating.
 */
export function normalizeSeverity(vuln: OsvVulnerability): VulnerabilitySeverity {
  const raw = vuln.database_specific?.severity?.toLowerCase()
  if (raw === 'low' || raw === 'moderate' || raw === 'high' || raw === 'critical')
    return raw
  if (raw === 'medium')
    return 'moderate'

  const { score } = extractCvss(vuln)
  if (score !== undefined) {
    if (score >= 9)
      return 'critical'
    if (score >= 7)
      return 'high'
    if (score >= 4)
      return 'moderate'
    return 'low'
  }

  return 'moderate'
}

function normalizeEcosystemPackageName(name: string, ecosystem?: string): string {
  if (ecosystem === 'PyPI')
    return name.toLowerCase().replace(/[-_.]+/g, '-')
  if (ecosystem === 'Packagist' || ecosystem === 'GitHub Actions')
    return name.toLowerCase()
  return name
}

/**
 * Find the affected range and corresponding `fixed` version matching
 * `installedVersion` (when supplied), avoiding false picks from an earlier
 * major branch in multi-branch advisories.
 */
function extractAffectedInfo(
  vuln: OsvVulnerability,
  packageName: string,
  installedVersion?: string,
  ecosystem?: string,
): { fixedVersion?: string, vulnerableRange?: string } {
  let fallbackFixed: string | undefined
  let fallbackRange: string | undefined
  const normalizedTarget = normalizeEcosystemPackageName(packageName, ecosystem)

  for (const affected of vuln.affected ?? []) {
    if (ecosystem && affected.package?.ecosystem && affected.package.ecosystem !== ecosystem)
      continue
    if (!affected.package?.name || normalizeEcosystemPackageName(affected.package.name, ecosystem) !== normalizedTarget)
      continue

    for (const range of affected.ranges ?? []) {
      // Skip GIT commit-SHA ranges; we want ecosystem/semver version ranges.
      if (range.type === 'GIT')
        continue

      let introduced: string | undefined
      let closedAfterIntro = false

      for (const event of range.events ?? []) {
        if (event.introduced !== undefined) {
          introduced = event.introduced
          closedAfterIntro = false
          continue
        }

        const fixed = event.fixed
        const lastAffected = event.last_affected
        if (!fixed && !lastAffected)
          continue

        closedAfterIntro = true
        const rangeLabel = formatRangeLabel(introduced, fixed, lastAffected)
        if (!fallbackFixed && fixed)
          fallbackFixed = fixed
        if (!fallbackRange && rangeLabel)
          fallbackRange = rangeLabel

        if (installedVersion) {
          const aboveIntro = !introduced || introduced === '0' || isAtLeast(installedVersion, introduced)
          const belowFix = fixed
            ? isLessThan(installedVersion, fixed)
            : (lastAffected ? isAtLeast(lastAffected, installedVersion) : true)

          if (aboveIntro && belowFix)
            return { fixedVersion: fixed, vulnerableRange: rangeLabel }
        }
      }

      // Open-ended range (introduced without fix/last_affected)
      if (introduced !== undefined && !closedAfterIntro) {
        const openLabel = introduced === '0' ? '>= 0' : `>= ${introduced}`
        if (!fallbackRange)
          fallbackRange = openLabel
        if (installedVersion && (introduced === '0' || isAtLeast(installedVersion, introduced))) {
          return { fixedVersion: undefined, vulnerableRange: openLabel }
        }
      }
    }
  }

  return { fixedVersion: fallbackFixed, vulnerableRange: fallbackRange }
}

function formatRangeLabel(introduced?: string, fixed?: string, lastAffected?: string): string | undefined {
  const parts: string[] = []
  if (introduced && introduced !== '0')
    parts.push(`>= ${introduced}`)
  if (fixed)
    parts.push(`< ${fixed}`)
  else if (lastAffected)
    parts.push(`<= ${lastAffected}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function resolveGhsaUrl(vuln: OsvVulnerability): string | undefined {
  if (vuln.id.startsWith('GHSA-'))
    return getGitHubAdvisoryUrl(vuln.id)
  const ghsaAlias = vuln.aliases?.find(alias => alias.startsWith('GHSA-'))
  if (ghsaAlias)
    return getGitHubAdvisoryUrl(ghsaAlias)
  return undefined
}

export interface AdvisoryQuery {
  name: string
  version: string
  ecosystem: string
}

/**
 * Looks up known vulnerabilities for dependency versions via the OSV.dev
 * aggregated advisory database.
 *
 * OSV is used rather than the GitHub Advisory GraphQL API because it needs no
 * authentication, covers npm and Packagist from one endpoint, and offers a
 * batch query that resolves an entire dependency tree in a couple of requests.
 *
 * @example
 * ```ts
 * const service = new SecurityAdvisoryService(logger)
 * const advisories = await service.findAdvisories([
 *   { name: 'lodash', version: '4.17.15', ecosystem: 'npm' },
 * ])
 * ```
 */
export class SecurityAdvisoryService {
  /** Memoized advisory detail lookups, keyed by OSV id. */
  private readonly detailCache = new AsyncMemo<OsvVulnerability | null>()

  /** Advisory ids of every package OSV answered for, keyed by {@link advisoryKey}. */
  private readonly answered = new Map<string, string[]>()

  constructor(
    private readonly logger: Logger,
    private readonly concurrency: number = 8,
  ) {}

  /**
   * Resolve advisories affecting each queried package version.
   *
   * Network failures degrade to an empty result rather than aborting a scan —
   * a dependency update run is still useful without advisory annotations, and
   * OSV being unreachable should not block security patches from shipping. A
   * caller whose answer *is* the lookup, such as an audit, passes `strict`:
   * there, "could not check" must not read as "nothing found".
   *
   * @param queries - Package/version pairs to check
   * @param options - Lookup behaviour
   * @param options.strict - Throw when any package could not be checked
   * @returns Map from `ecosystem:name@version` to the advisories affecting it
   * @throws {AdvisoryLookupError} In strict mode, when the lookup is incomplete
   */
  async findAdvisories(
    queries: readonly AdvisoryQuery[],
    options: { strict?: boolean } = {},
  ): Promise<Map<string, SecurityAdvisory[]>> {
    const result = new Map<string, SecurityAdvisory[]>()
    if (queries.length === 0)
      return result

    const { byKey: idsByQuery, unchecked, reason } = await this.queryBatch(queries)
    if (options.strict && unchecked > 0)
      throw new AdvisoryLookupError(`Could not check ${unchecked} of ${queries.length} package(s) against OSV: ${reason}`)

    const uniqueIds = [...new Set([...idsByQuery.values()].flat())]
    if (uniqueIds.length === 0)
      return result

    this.logger.debug(`Fetching details for ${uniqueIds.length} advisory record(s)`)
    const details = await mapWithConcurrency(
      uniqueIds,
      id => this.fetchVulnerability(id),
      this.concurrency,
    )

    const missing = uniqueIds.filter((_, index) => !details[index])
    if (options.strict && missing.length > 0)
      throw new AdvisoryLookupError(`Could not read ${missing.length} advisory record(s) from OSV: ${missing.slice(0, 5).join(', ')}`)

    const byId = new Map<string, OsvVulnerability>()
    for (const vuln of details) {
      if (vuln && !(vuln.withdrawn && Date.parse(vuln.withdrawn) <= Date.now()))
        byId.set(vuln.id, vuln)
    }

    for (const [key, ids] of idsByQuery) {
      const colonIdx = key.indexOf(':')
      const atIdx = key.lastIndexOf('@')
      const ecosystem = key.slice(0, colonIdx)
      const packageName = key.slice(colonIdx + 1, atIdx)
      const installedVersion = key.slice(atIdx + 1)
      const advisories: SecurityAdvisory[] = []

      for (const id of ids) {
        const vuln = byId.get(id)
        if (!vuln)
          continue

        const cvss = extractCvss(vuln)
        const affected = extractAffectedInfo(vuln, packageName, installedVersion, ecosystem)
        const ghsaUrl = resolveGhsaUrl(vuln)
        const cweIds = vuln.database_specific?.cwe_ids?.filter(Boolean)

        advisories.push({
          id: vuln.id,
          aliases: vuln.aliases ?? [],
          summary: vuln.summary?.trim() || vuln.details?.split('\n').find(line => line.trim())?.trim() || 'No summary provided',
          severity: normalizeSeverity(vuln),
          url: `https://osv.dev/vulnerability/${vuln.id}`,
          ...(ghsaUrl ? { ghsaUrl } : {}),
          fixedVersion: affected.fixedVersion,
          ...(affected.vulnerableRange ? { vulnerableRange: affected.vulnerableRange } : {}),
          ...(cvss.score !== undefined ? { cvssScore: cvss.score } : {}),
          ...(cvss.vector ? { cvssVector: cvss.vector } : {}),
          ...(cweIds && cweIds.length > 0 ? { cweIds } : {}),
          ...(vuln.published ? { publishedAt: vuln.published } : {}),
          ...(vuln.modified ? { modifiedAt: vuln.modified } : {}),
        })
      }

      if (advisories.length > 0) {
        advisories.sort((a, b) =>
          (SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity])
          || ((b.cvssScore ?? -1) - (a.cvssScore ?? -1)),
        )
        result.set(key, advisories)
      }
    }

    return result
  }

  /**
   * Annotate updates whose current version has known advisories.
   *
   * Only advisories the update actually resolves are attached: an advisory
   * with no fix, or one whose fixed version is still ahead of the proposed
   * version, would be misleading on a PR that does not address it.
   *
   * @param updates - Candidate updates to annotate, mutated in place
   * @param minimumSeverity - Drop advisories below this level
   * @returns The same array, for chaining
   */
  async annotateUpdates(
    updates: PackageUpdate[],
    minimumSeverity: VulnerabilitySeverity = 'low',
  ): Promise<PackageUpdate[]> {
    const queries: AdvisoryQuery[] = []
    const queryIndexes: number[] = []

    updates.forEach((update, index) => {
      const query = advisoryQueryFor(update, update.currentVersion)
      if (!query)
        return
      queries.push(query)
      queryIndexes.push(index)
    })

    if (queries.length === 0)
      return updates

    const advisoriesByKey = await this.findAdvisories(queries)
    const threshold = SEVERITY_ORDER[minimumSeverity]
    let annotated = 0

    queries.forEach((query, position) => {
      const advisories = advisoriesByKey.get(advisoryKey(query))
      if (!advisories?.length)
        return

      const update = updates[queryIndexes[position]]
      const relevant = advisories.filter((advisory) => {
        if (SEVERITY_ORDER[advisory.severity] < threshold)
          return false
        // Without a stated fix we cannot claim this update resolves anything.
        if (!advisory.fixedVersion)
          return false
        return isAtLeast(advisoryVersion(update.newVersion), advisory.fixedVersion)
      })

      if (relevant.length > 0) {
        update.securityAdvisories = relevant
        annotated++
      }
    })

    if (annotated > 0)
      this.logger.info(`🔒 ${annotated} update(s) resolve known security advisories`)

    return updates
  }

  /**
   * Run the OSV batch endpoint over all queries, chunked to the API limit.
   * A package it already answered for is not asked about again.
   *
   * @returns Advisory ids per {@link advisoryKey}, and how many queries went
   * unanswered with the reason the last one did
   */
  private async queryBatch(
    queries: readonly AdvisoryQuery[],
  ): Promise<{ byKey: Map<string, string[]>, unchecked: number, reason: string }> {
    const byKey = new Map<string, string[]>()
    const failed = new Set<string>()
    const isNew = (query: AdvisoryQuery): boolean => !this.answered.has(advisoryKey(query))
    const asked = queries.filter(isNew)
    let pending: Array<{ query: AdvisoryQuery, pageToken?: string }> = asked.map(query => ({ query }))
    let unchecked = 0
    let reason = ''

    while (pending.length > 0) {
      const nextPages: typeof pending = []

      for (const batch of chunk(pending, BATCH_SIZE)) {
        try {
          const results = await this.requestBatch(batch)
          batch.forEach(({ query }, index) => {
            const entry = results[index]
            const ids = entry?.vulns?.map(vuln => vuln.id) ?? []
            if (ids.length > 0)
              byKey.set(advisoryKey(query), [...byKey.get(advisoryKey(query)) ?? [], ...ids])
            if (entry?.next_page_token)
              nextPages.push({ query, pageToken: entry.next_page_token })
          })
        }
        catch (error) {
          unchecked += batch.length
          batch.forEach(({ query }) => failed.add(advisoryKey(query)))
          reason = formatError(error)
          this.logger.warn(`OSV advisory lookup failed: ${reason}`)
        }
      }

      pending = nextPages
    }

    for (const key of asked.map(advisoryKey)) {
      if (!failed.has(key))
        this.answered.set(key, byKey.get(key) ?? [])
    }
    for (const key of queries.map(advisoryKey)) {
      const ids = this.answered.get(key)
      if (ids?.length)
        byKey.set(key, ids)
    }

    return { byKey, unchecked, reason }
  }

  private async requestBatch(
    batch: ReadonlyArray<{ query: AdvisoryQuery, pageToken?: string }>,
  ): Promise<NonNullable<OsvBatchResponse['results']>> {
    const response = await fetchWithTimeout(`${OSV_API}/v1/querybatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'buddy' },
      body: JSON.stringify({
        queries: batch.map(({ query, pageToken }) => ({
          package: { name: query.name, ecosystem: query.ecosystem },
          version: query.version,
          ...(pageToken ? { page_token: pageToken } : {}),
        })),
      }),
      // A batch query has no side effects, so replaying it is safe despite
      // being a POST.
      retryNonIdempotent: true,
      onRetry: ({ delayMs, reason }) =>
        this.logger.debug(`OSV batch retry in ${Math.round(delayMs / 1000)}s (${reason})`),
    })
    if (!response.ok)
      throw new Error(`HTTP ${response.status}`)

    const { results } = await response.json() as OsvBatchResponse
    if (results?.length !== batch.length)
      throw new Error(`expected ${batch.length} results, got ${results?.length ?? 0}`)
    return results
  }

  /** Fetch one advisory record, memoized across the run. */
  private async fetchVulnerability(id: string): Promise<OsvVulnerability | null> {
    return this.detailCache.get(id, async () => {
      try {
        const response = await fetchWithTimeout(`${OSV_API}/v1/vulns/${encodeURIComponent(id)}`, {
          headers: { 'User-Agent': 'buddy' },
        })
        if (!response.ok)
          return null
        return await response.json() as OsvVulnerability
      }
      catch (error) {
        this.logger.debug(`Failed to fetch advisory ${id}:`, error)
        return null
      }
    })
  }
}

/** The lookup for one version of an updated package, or `null` when OSV does not cover it. */
function advisoryQueryFor(update: Pick<PackageUpdate, 'name' | 'dependencyType'>, declared: string): AdvisoryQuery | null {
  const ecosystem = toOsvEcosystem(update.dependencyType)
  // Actions are referenced as `v4`, which OSV indexes as `4`. Sending the
  // written form matches nothing and would read as "no advisories".
  const version = advisoryVersion(declared).replace(/^v/i, '')
  return ecosystem && version ? { name: update.name, version, ecosystem } : null
}

/**
 * Build a policy that refuses versions less safe than the one in use.
 *
 * The newest release can carry an advisory of its own. An older one without it
 * is the better proposal, and no proposal is better than a vulnerable one.
 * A version that also fixes something at least as severe is still allowed.
 *
 * @param service - Where to look advisories up
 * @param candidates - Updates about to be settled, looked up together
 * @param minimumSeverity - Ignore advisories below this level
 * @returns The check. It allows everything OSV gave no answer about
 */
export function createAdvisoryCheck(
  service: Pick<SecurityAdvisoryService, 'findAdvisories'>,
  candidates: readonly PackageUpdate[],
  minimumSeverity: VulnerabilitySeverity = 'low',
): (update: PackageUpdate) => Promise<boolean> {
  const found = new Map<string, Promise<SecurityAdvisory[]>>()
  const lookUp = (queries: Array<AdvisoryQuery | null>): void => {
    const missing = queries.filter(query => query !== null && !found.has(advisoryKey(query))) as AdvisoryQuery[]
    if (missing.length === 0)
      return
    const answer = service.findAdvisories([...new Map(missing.map(query => [advisoryKey(query), query])).values()])
    for (const query of missing) {
      found.set(advisoryKey(query), answer.then(advisories => (advisories.get(advisoryKey(query)) ?? [])
        .filter(({ severity }) => SEVERITY_ORDER[severity] >= SEVERITY_ORDER[minimumSeverity])))
    }
  }
  const queriesFor = (update: PackageUpdate): [AdvisoryQuery | null, AdvisoryQuery | null] =>
    [advisoryQueryFor(update, update.currentVersion), advisoryQueryFor(update, update.newVersion)]
  const worst = (advisories: SecurityAdvisory[]): number => Math.max(-1, ...advisories.map(({ severity }) => SEVERITY_ORDER[severity]))

  let isPrepared = false
  return async (update) => {
    if (!isPrepared) {
      isPrepared = true
      lookUp(candidates.flatMap(queriesFor))
    }
    const [current, proposed] = queriesFor(update)
    if (!current || !proposed)
      return true
    lookUp([current, proposed])
    const [before, after] = await Promise.all([current, proposed].map(query => found.get(advisoryKey(query))!))
    const introduced = after!.filter(({ id }) => !before!.some(advisory => advisory.id === id))
    const resolved = before!.filter(({ id }) => !after!.some(advisory => advisory.id === id))
    return introduced.length === 0 || worst(resolved) >= worst(introduced)
  }
}

/** Stable key identifying a package version across batch request/response. */
export function advisoryKey(query: AdvisoryQuery): string {
  return `${query.ecosystem}:${query.name}@${query.version}`
}

/**
 * Reduce a version constraint to its first candidate version for OSV.
 * Pantry prefixes numeric pins with an @ separator, and compound ranges
 * (`>=1.0.0 <2.0.0`, `^1.0.0 || ^2.0.0`) are split to their first comparator.
 */
export function advisoryVersion(version: string): string {
  const firstClause = version.trim().split(/[,|]+/)[0]?.trim() ?? ''
  // Upper-bound-only or exclusion constraints (`<2.0.0`, `<=2.0.0`, `!=1.0.0`)
  // do not name an installed version to query against OSV.
  if (/^(?:<=?|!=)/.test(firstClause))
    return ''
  const withoutOp = firstClause.replace(/^[\^~>=@\s]*v?(?=\d)/i, '')
  const token = withoutOp.split(/\s+/)[0]?.trim() ?? ''
  return /^\d/.test(token) ? token : ''
}

/**
 * Whether `version` is greater than or equal to `target`, handling 1-, 2-, 3-,
 * and 4-part versions accurately (unlike `Bun.semver.order`, which misorders
 * 1-/2-part versions and throws on 4-part versions).
 */
function isAtLeast(version: string, target: string): boolean {
  if (!version || !target)
    return false
  return compareNumeric(version, target) >= 0
}

function isLessThan(version: string, target: string): boolean {
  if (!version || !target)
    return false
  return compareNumeric(version, target) < 0
}
