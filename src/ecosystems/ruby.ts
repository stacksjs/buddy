import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  VersionInfo,
} from './types'
import { fetchWithTimeout } from '../utils/http'
import { compareNumeric, detectFiles, escapeRegex, numericUpdateType, regenerateWith } from './shared'

/** `gem 'rails', '~> 7.0'` — the name (including dotted gems like `aws-sdk-s3` or `net.http`) and its first version constraint. */
const GEM_LINE = /^\s*gem\s+[\u0022\u0027]([\w.-]+)[\u0022\u0027]\s*(?:,\s*[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027])?/

/** `spec.add_dependency 'rails', '~> 7.0'` / `s.add_development_dependency 'rspec', '~> 3.12'`. */
const GEMSPEC_LINE = /^\s*\w+\.add_(runtime_|development_)?dependency\s*\(?\s*[\u0022\u0027]([\w.-]+)[\u0022\u0027]\s*(?:,\s*[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027])?/

/**
 * Which `group` a gem line sits inside, when the file uses blocks.
 *
 * The group names are captured lazily up to the trailing `do`, which has to be
 * matched as a word — a character class excluding `d` would fail on every
 * group whose name contains one, `:development` included.
 */
const GROUP_OPEN = /^\s*group\s+(.+?)\s+do\s*$/
const OTHER_BLOCK_OPEN = /^\s*(?:(?:if|unless|case|begin|while|until|for)\b|\S.*\bdo\s*(?:\|[^|]*\|\s*)?$)/
const BLOCK_END = /^\s*end\s*$/

/**
 * Ruby gems, from a `Gemfile`.
 *
 * The pessimistic operator (`~>`) is preserved on write: it is the whole of a
 * Gemfile's version policy, and replacing it with an exact version would turn
 * a deliberately flexible constraint into a pin.
 */
export const rubyAdapter: EcosystemAdapter = {
  name: 'ruby',
  manifestPatterns: ['Gemfile', '*.gemspec'],

  async detect(dir: string): Promise<string[]> {
    return detectFiles(dir, this.manifestPatterns)
  },

  async parse(file: string, content: string): Promise<EcosystemDependency[]> {
    const dependencies: EcosystemDependency[] = []
    const isGemspec = file.endsWith('.gemspec')
    // Track nested blocks (`group` vs non-group `if`/`unless`/`platforms`/`source`...`end`)
    // so an inner `end` does not prematurely pop an outer `group`.
    const blockStack: Array<string | null> = []

    const currentGroup = (): string => {
      for (let i = blockStack.length - 1; i >= 0; i--) {
        if (blockStack[i])
          return blockStack[i]!
      }
      return 'dependencies'
    }

    for (const line of content.split('\n')) {
      // Comments first: a commented-out gem line is not a dependency.
      const withoutComment = line.replace(/#.*$/, '')

      if (isGemspec) {
        const specMatch = GEMSPEC_LINE.exec(withoutComment)
        if (specMatch?.[2] && specMatch[3]) {
          dependencies.push({
            name: specMatch[2],
            currentVersion: specMatch[3],
            section: specMatch[1] === 'development_' ? 'devDependencies' : 'dependencies',
            file,
          })
        }
        continue
      }

      const groupOpen = GROUP_OPEN.exec(withoutComment)
      if (groupOpen) {
        blockStack.push(groupOpen[1].replace(/[:\u0027\u0022,\s]/g, '') || 'default')
        continue
      }

      if (BLOCK_END.test(withoutComment)) {
        blockStack.pop()
        continue
      }

      if (OTHER_BLOCK_OPEN.test(withoutComment) && !/\bend\s*$/.test(withoutComment)) {
        blockStack.push(null)
        continue
      }

      const match = GEM_LINE.exec(withoutComment)
      if (!match?.[1])
        continue

      // A gem with no constraint floats to whatever bundler resolves; there is
      // no version in the file to update.
      if (!match[2])
        continue

      // Path and git gems are not from RubyGems.
      if (/\b(?:path|git|github|branch):/.test(withoutComment))
        continue

      dependencies.push({
        name: match[1],
        currentVersion: match[2],
        section: currentGroup(),
        file,
      })
    }

    return dependencies
  },

  async latest(dependency: EcosystemDependency, options: LatestOptions = {}): Promise<VersionInfo | null> {
    const base = options.registryUrl ?? 'https://rubygems.org'
    const response = await fetchWithTimeout(
      `${base}/api/v1/versions/${encodeURIComponent(dependency.name)}.json`,
      { headers: { 'User-Agent': 'buddy', 'Accept': 'application/json' } },
    ).catch(() => null)

    if (!response?.ok)
      return null

    const versions = await response.json().catch(() => null) as Array<{
      number?: string
      created_at?: string
      prerelease?: boolean
      yanked?: boolean
    }> | null

    if (!Array.isArray(versions) || versions.length === 0)
      return null

    const usable = versions
      .filter(entry => entry.number && !entry.yanked)
      .filter(entry => options.includePrerelease ? true : !entry.prerelease)
      .sort((a, b) => compareNumeric(a.number!, b.number!))

    const newest = usable[usable.length - 1]
    if (!newest?.number)
      return null

    return {
      latest: newest.number,
      ...(newest.created_at ? { publishedAt: new Date(newest.created_at) } : {}),
      homepage: `${base}/gems/${dependency.name}`,
    }
  },

  applyUpdate(content: string, update: EcosystemUpdate): string {
    const name = escapeRegex(update.name)
    const current = escapeRegex(update.currentVersion)

    // The operator is carried across from the current constraint, so `~> 7.0`
    // becomes `~> 7.1` rather than a bare pin.
    const operator = /^\s*(~>|>=|<=|>|<|=)?\s*/.exec(update.currentVersion)?.[1] ?? ''
    const replacement = operator ? `${operator} ${update.newVersion}` : update.newVersion

    return content
      .replace(
        new RegExp(`^(\\s*gem\\s+[\\u0022\\u0027]${name}[\\u0022\\u0027]\\s*,\\s*[\\u0022\\u0027])${current}([\\u0022\\u0027])`, 'gm'),
        `$1${replacement}$2`,
      )
      .replace(
        new RegExp(`^(\\s*\\w+\\.add_(?:runtime_|development_)?dependency\\s*\\(?\\s*[\\u0022\\u0027]${name}[\\u0022\\u0027]\\s*,\\s*[\\u0022\\u0027])${current}([\\u0022\\u0027])`, 'gm'),
        `$1${replacement}$2`,
      )
  },

  async postWrite(dir: string): Promise<{ regenerated: string[], note?: string }> {
    return regenerateWith(dir, [{ lockfile: 'Gemfile.lock', command: ['bundle', 'lock', '--update'] }])
  },

  osvEcosystem: 'RubyGems',
  compareVersions: compareNumeric,
  updateType: numericUpdateType,
}
