import type { Logger } from '../utils/logger'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'

/** A release cycle, as endoflife.date reports it. */
export interface EolCycle {
  cycle: string
  /** ISO date, `true` when already ended, `false` when it never ends */
  eol: string | boolean
  latest?: string
  /** ISO date the cycle becomes long-term support, or whether it is */
  lts?: string | boolean
  /** ISO date support ended, when the product distinguishes it */
  support?: string | boolean
}

/** What is known about a base image's support window. */
export interface EolStatus {
  product: string
  cycle: string
  /** Whether the cycle has passed its end-of-life date */
  eol: boolean
  /** The date it ends or ended, absent when it never does */
  date?: string
  /** Days until end of life; negative when already past */
  daysRemaining?: number
}

/**
 * Docker images whose support windows endoflife.date tracks.
 *
 * Mapped explicitly rather than guessed from the image name: `node` and
 * `nodejs` are the same product under different names, and an image whose
 * product slug is wrong would report a support window belonging to something
 * else entirely.
 */
export const EOL_PRODUCTS: Record<string, string> = {
  'node': 'nodejs',
  'library/node': 'nodejs',
  'python': 'python',
  'library/python': 'python',
  'debian': 'debian',
  'library/debian': 'debian',
  'ubuntu': 'ubuntu',
  'library/ubuntu': 'ubuntu',
  'alpine': 'alpine',
  'library/alpine': 'alpine',
  'php': 'php',
  'library/php': 'php',
  'ruby': 'ruby',
  'library/ruby': 'ruby',
  'golang': 'go',
  'library/golang': 'go',
  'postgres': 'postgresql',
  'library/postgres': 'postgresql',
  'mysql': 'mysql',
  'library/mysql': 'mysql',
  'redis': 'redis',
  'library/redis': 'redis',
  'nginx': 'nginx',
  'library/nginx': 'nginx',
}

/** The endoflife.date product slug for an image, when there is one. */
export function productFor(image: string): string | null {
  const withoutRegistry = image
    .trim()
    .replace(/^(?:docker\.io|registry-1\.docker\.io|index\.docker\.io)\//, '')
  return EOL_PRODUCTS[withoutRegistry] ?? null
}

/** The release cycle a tag belongs to, e.g. `20.11-alpine` → `20`. */
export function cycleFor(tag: string, cycles: EolCycle[]): EolCycle | null {
  const match = /^v?(\d+(?:\.\d+)*)/.exec(tag.trim())
  if (!match)
    return null

  const parts = match[1].split('.')

  // Longest cycle first, so `3.18` wins over `3` for an Alpine tag that names
  // both — reporting the wrong cycle means reporting the wrong support window.
  for (let length = parts.length; length >= 1; length--) {
    const candidate = parts.slice(0, length).join('.')
    const cycle = cycles.find(entry => entry.cycle === candidate)
    if (cycle)
      return cycle
  }

  return null
}

/** The release cycles of a product, null when endoflife.date does not answer. */
async function fetchCycles(product: string, options: { logger?: Logger, baseUrl?: string } = {}): Promise<EolCycle[] | null> {
  const base = options.baseUrl ?? 'https://endoflife.date'
  const response = await fetchWithTimeout(`${base}/api/${product}.json`, {
    headers: { 'User-Agent': 'buddy', 'Accept': 'application/json' },
  }).catch(() => null)
  const cycles = response?.ok ? await response.json().catch(() => null) as unknown : null
  if (Array.isArray(cycles))
    return cycles as EolCycle[]

  const logger = options.logger ?? getDefaultLogger()
  logger.debug(`Could not read the release cycles of ${product}`)
  return null
}

/** Products that release versions nobody is meant to stay on between the long-term ones. */
const LTS_PRODUCTS = new Set(['nodejs', 'ubuntu'])

function isLongTermSupport(cycle: EolCycle | null, now: Date): boolean {
  return typeof cycle?.lts === 'string' ? new Date(cycle.lts) <= now : cycle?.lts === true
}

/**
 * Leave out tags that would take an image off long-term support.
 *
 * `node:22` moves to 24, not to 25, which is dropped after half a year. An
 * image already on such a release may go to any newer one.
 *
 * @param image - Image name
 * @param tag - Tag in use
 * @param candidates - Newer tags
 * @param now - Injected so results are reproducible
 * @returns The candidates to offer, or null when it cannot be told which qualify
 */
export async function keepLongTermSupport(image: string, tag: string, candidates: string[], now: Date = new Date()): Promise<string[] | null> {
  const product = productFor(image)
  if (!product || !LTS_PRODUCTS.has(product) || candidates.length === 0)
    return candidates

  const cycles = await fetchCycles(product)
  if (!cycles)
    return null
  const current = cycleFor(tag, cycles)
  if (!isLongTermSupport(current, now))
    return candidates
  return candidates.filter((candidate) => {
    const cycle = cycleFor(candidate, cycles)
    return cycle === current || isLongTermSupport(cycle, now)
  })
}

/**
 * The newest release of a product that is long-term support now.
 *
 * @param product - Product as endoflife.date names it
 * @param now - Injected so results are reproducible
 * @returns The version, or null when it cannot be told
 */
export async function latestLongTermSupport(product: string, now: Date = new Date()): Promise<string | null> {
  const cycles = await fetchCycles(product)
  return cycles?.find(cycle => isLongTermSupport(cycle, now))?.latest ?? null
}

/**
 * Look up whether a base image's release cycle is past end of life.
 *
 * Container advisories are thin in OSV, so the practical question for a base
 * image is not "does it have a known CVE" but "is anyone still shipping
 * security patches for it". An image on an EOL cycle stops receiving fixes
 * entirely, which is a more consequential fact than any single advisory.
 *
 * @param image - Image name, with or without a registry
 * @param tag - The tag in the file
 * @param options - Clock and logger, injected so results are reproducible
 * @returns The support status, or null when the product is not tracked
 * @example
 * ```ts
 * const status = await checkEol('node', '18-alpine')
 * if (status?.eol)
 *   findings.push(`node:18 reached end of life on ${status.date}`)
 * ```
 */
export async function checkEol(
  image: string,
  tag: string,
  options: { now?: Date, logger?: Logger, baseUrl?: string } = {},
): Promise<EolStatus | null> {
  const logger = options.logger ?? getDefaultLogger()
  const product = productFor(image)
  if (!product)
    return null

  const cycles = await fetchCycles(product, { ...options, logger })
  if (!cycles)
    return null

  const cycle = cycleFor(tag, cycles)
  if (!cycle)
    return null

  // `false` means the cycle has no announced end; that is not "unknown", it is
  // "supported indefinitely", and reporting it as a risk would be wrong.
  if (cycle.eol === false)
    return { product, cycle: cycle.cycle, eol: false }

  if (cycle.eol === true)
    return { product, cycle: cycle.cycle, eol: true }

  const eolDate = new Date(cycle.eol)
  if (Number.isNaN(eolDate.getTime()))
    return { product, cycle: cycle.cycle, eol: false }

  const now = options.now ?? new Date()
  const rawDays = Math.round((eolDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
  const daysRemaining = rawDays === 0 ? 0 : rawDays

  return {
    product,
    cycle: cycle.cycle,
    eol: now.getTime() >= eolDate.getTime(),
    date: cycle.eol,
    daysRemaining,
  }
}

/** How soon an approaching end of life is worth mentioning. */
export const EOL_WARNING_DAYS = 90

/**
 * Describe a support status for a pull request or a gate.
 *
 * @param status - The status to describe
 * @returns A sentence, or empty when there is nothing worth saying
 */
export function describeEol(status: EolStatus | null): string {
  if (!status)
    return ''

  if (status.eol) {
    return status.date
      ? `\`${status.product} ${status.cycle}\` reached end of life on ${status.date} and no longer receives security fixes.`
      : `\`${status.product} ${status.cycle}\` has reached end of life and no longer receives security fixes.`
  }

  if (status.daysRemaining !== undefined && status.daysRemaining <= EOL_WARNING_DAYS) {
    return `\`${status.product} ${status.cycle}\` reaches end of life in ${status.daysRemaining} day(s), on ${status.date}.`
  }

  return ''
}
