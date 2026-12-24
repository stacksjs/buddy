import type { ConfigIssue } from './config-validation'
import type { BuddyConfig } from './types'
import { isPlainObject } from './utils/guards'

/**
 * What a value of type `T` is described as. Every key of `T` has to be there,
 * so a setting that is added to the type and not here does not compile.
 *
 * `any` stands for a value another check is responsible for.
 */
type Shape<T> = 'any' | (
  [T] extends [boolean] ? 'boolean'
    : [T] extends [number] ? 'number'
      : [T] extends [string] ? 'string'
        : [T] extends [ReadonlyArray<infer Entry>] ? readonly [Shape<NonNullable<Entry>>]
          : { readonly [Key in keyof T]-?: Shape<NonNullable<T[Key]>> }
)

const LABELS_AND_PEOPLE = { labels: ['string'], assignees: ['string'], reviewers: ['string'] } as const

const CONFIG_SHAPE: Shape<BuddyConfig> = {
  verbose: 'boolean',
  logLevel: 'string',
  repository: { provider: 'string', owner: 'string', name: 'string', baseBranch: 'string', token: 'string', apiUrl: 'string', serverUrl: 'string' },
  registries: { npm: 'string', npmScopes: 'any', composer: 'string', docker: 'any' },
  security: { enabled: 'boolean', prioritize: 'boolean', label: 'string', minimumSeverity: 'string' },
  schedule: { cron: 'string', timezone: 'string' },
  packages: {
    strategy: 'string',
    ignore: ['string'],
    ignorePaths: ['string'],
    pin: 'any',
    groups: [{ name: 'string', patterns: ['string'], strategy: 'string' }],
    includePrerelease: 'boolean',
    excludeMajor: 'boolean',
    respectLatest: 'boolean',
    engines: 'boolean',
    minimumReleaseAge: 'number',
    minimumReleaseAgeExclude: ['string'],
    // An unknown key in a rule is an error: the rule would apply to more.
    rules: 'any',
    detectResolutionDrift: 'boolean',
  },
  gates: {
    titleFormat: 'string',
    description: { mode: 'string', requireSections: ['string'] },
    dependencyGate: { mode: 'string', licenseAllowlist: ['string'], blockVulnerable: 'boolean', blockDeprecated: 'boolean', blockEol: 'boolean' },
    linkedIssue: 'string',
    custom: [{ name: 'string', assertion: 'string', mode: 'string' }],
    postMerge: { changelog: { enabled: 'boolean', path: 'string' }, commentOnIssues: 'boolean', refreshDashboard: 'boolean' },
  },
  issues: { quickLinks: 'boolean', dependencyContext: 'boolean' },
  reports: { enabled: 'boolean', period: 'string', prompt: 'string', title: 'string', labels: ['string'] },
  analysis: { enabled: 'boolean', tools: 'any' },
  ai: {
    enabled: 'boolean',
    provider: 'string',
    model: 'string',
    effort: 'string',
    apiKeyEnv: 'string',
    baseUrl: 'string',
    maxTokensPerRun: 'number',
    maxInputTokensPerRun: 'number',
    allowUnisolatedCommands: 'boolean',
    testCommand: 'string',
    majorUpgrades: { enabled: 'boolean', autoMigrate: 'boolean', draftBelowConfidence: 'string', maxAttempts: 'number', packages: ['string'] },
    review: {
      enabled: 'boolean',
      profile: 'string',
      drafts: 'boolean',
      autoReview: 'boolean',
      ignoreTitleKeywords: ['string'],
      ignoreUsernames: ['string'],
      baseBranches: ['string'],
      labels: ['string'],
      paths: ['string'],
      requestChangesOn: 'string',
      maxPasses: 'number',
      maxLookups: 'number',
      summaryOnly: 'boolean',
      pathFilters: ['string'],
      pathInstructions: [{ path: 'string', instructions: 'string' }],
      // A list, or `false`.
      guidelineFiles: 'any',
      instructions: 'string',
    },
  },
  notifications: {
    slack: { webhookEnv: 'string', events: ['string'] },
    discord: { webhookEnv: 'string', events: ['string'] },
    webhooks: [{ url: 'string', secretEnv: 'string', events: ['string'] }],
  },
  maxPRsPerRun: 'number',
  pullRequest: {
    commitMessageFormat: 'string',
    titleFormat: 'string',
    bodyTemplate: 'string',
    autoMerge: { enabled: 'boolean', strategy: 'string', conditions: ['string'], requireGreenCI: 'boolean', optOutLabel: 'string' },
    teamReviewers: ['string'],
    ...LABELS_AND_PEOPLE,
  },
  releaseNotes: { enabled: 'boolean', sanitizeReferences: 'boolean', maxReleases: 'number', maxBodyLength: 'number', includeCompareLinks: 'boolean' },
  workflows: {
    enabled: 'boolean',
    outputDir: 'string',
    templates: { comprehensive: 'boolean', daily: 'boolean', weekly: 'boolean', monthly: 'boolean', docker: 'boolean', monorepo: 'boolean' },
    custom: [{ name: 'string', schedule: 'string', strategy: 'string', autoMerge: 'boolean', ...LABELS_AND_PEOPLE }],
  },
  dashboard: {
    enabled: 'boolean',
    title: 'string',
    bodyTemplate: 'string',
    labels: ['string'],
    assignees: ['string'],
    includePackageJson: 'boolean',
    includeDependencyFiles: 'boolean',
    includeGitHubActions: 'boolean',
    showOpenPRs: 'boolean',
    showDetectedDependencies: 'boolean',
    showDeprecatedDependencies: 'boolean',
    issueNumber: 'number',
    pin: 'boolean',
  },
}

/** Same as {@link Shape}, for a walk that does not know where it is. */
type AnyShape = string | readonly [AnyShape] | { readonly [key: string]: AnyShape }

/** How a value differs from its shape. */
interface Mismatch extends ConfigIssue {
  kind: 'type' | 'unknown'
}

/** How many letters have to be added, removed or changed to get from one word to the other. */
function distance(from: string, to: string): number {
  let previous = Array.from({ length: to.length + 1 }, (_, index) => index)
  for (let i = 1; i <= from.length; i++) {
    const current = [i]
    for (let j = 1; j <= to.length; j++)
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (from[i - 1] === to[j - 1] ? 0 : 1))
    previous = current
  }
  return previous[to.length]!
}

/** The known key somebody most likely meant. */
function closest(key: string, known: string[]): string | undefined {
  const [best] = known
    .map(name => ({ name, edits: distance(key.toLowerCase(), name.toLowerCase()) }))
    .sort((a, b) => a.edits - b.edits)
  return best && best.edits <= Math.max(1, Math.floor(key.length / 3)) ? best.name : undefined
}

function compare(value: unknown, shape: AnyShape, path: string, found: Mismatch[]): void {
  if (value === undefined || shape === 'any')
    return

  const expected = typeof shape === 'string' ? `a ${shape}` : Array.isArray(shape) ? 'an array' : 'an object'
  const fits = typeof shape === 'string' ? typeof value === shape : Array.isArray(shape) ? Array.isArray(value) : isPlainObject(value)
  if (!fits) {
    found.push({ kind: 'type', path, message: `expected ${expected}, got ${JSON.stringify(value) ?? String(value)}` })
    return
  }

  if (Array.isArray(value)) {
    value.forEach((entry, index) => compare(entry, (shape as readonly [AnyShape])[0], `${path}[${index}]`, found))
    return
  }
  if (!isPlainObject(value))
    return

  const known = shape as { readonly [key: string]: AnyShape }
  for (const [key, entry] of Object.entries(value)) {
    const at = path ? `${path}.${key}` : key
    if (Object.hasOwn(known, key)) {
      compare(entry, known[key]!, at, found)
    }
    // What an editor reads in a JSON file.
    else if (at !== '$schema') {
      const meant = closest(key, Object.keys(known))
      found.push({ kind: 'unknown', path: at, message: `is not a setting and has no effect${meant ? `; did you mean \`${meant}\`?` : ''}` })
    }
  }
}

/**
 * Find values of the wrong type, at any depth.
 *
 * @param config - Configuration to check
 */
export function findWrongTypes(config: BuddyConfig): ConfigIssue[] {
  const found: Mismatch[] = []
  compare(config, CONFIG_SHAPE as AnyShape, '', found)
  return found.filter(({ kind }) => kind === 'type').map(({ path, message }) => ({ path, message }))
}

/**
 * Find settings Buddy does not have, which would otherwise do nothing without
 * a word. They are no error: the rest of the file still means what it says.
 *
 * @param config - Configuration to check
 */
export function findUnknownKeys(config: BuddyConfig): ConfigIssue[] {
  const found: Mismatch[] = []
  compare(config, CONFIG_SHAPE as AnyShape, '', found)
  return found.filter(({ kind }) => kind === 'unknown').map(({ path, message }) => ({ path, message }))
}
