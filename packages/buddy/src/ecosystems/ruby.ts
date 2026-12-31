import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  VersionInfo,
} from './types'
import { floorOf, rewriteConstraint } from './constraints'
import { compareNumeric, detectFiles, escapeRegex, fetchRegistryJson, isQueryableUrl, numericUpdateType, regenerateWith } from './shared'

/** `gem 'rails', '~> 7.0'` — the name (including dotted gems like `aws-sdk-s3` or `net.http`) and its version constraints. */
const GEM_LINE = /^\s*gem\s+[\u0022\u0027]([\w.-]+)[\u0022\u0027]\s*((?:,\s*[\u0022\u0027][^\u0022\u0027]+[\u0022\u0027](?!\s*=>)\s*)*)/

/** `spec.add_dependency 'rails', '~> 7.0'` / `s.add_development_dependency 'rspec', '~> 3.12'`. */
const GEMSPEC_LINE = /^\s*\w+\.add_(runtime_|development_)?dependency\s*\(?\s*[\u0022\u0027]([\w.-]+)[\u0022\u0027]\s*((?:,\s*[\u0022\u0027][^\u0022\u0027]+[\u0022\u0027](?!\s*=>)\s*)*)/

/** The constraints in `, '>= 1.0', '< 2.0'`, joined the way they combine. */
function joinConstraints(source: string | undefined): string {
  return [...(source ?? '').matchAll(/[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027]/g)].map(match => match[1]!.trim()).join(', ')
}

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

/** `source 'https://gems.example.com'`, for the whole file or, with `do`, for a block. */
const SOURCE_LINE = /^\s*source[\s(]+[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027]/
/** `git '…' do`, `github '…' do` and `path '…' do`: gems that no registry has. */
const CHECKOUT_OPEN = /^\s*(?:git|github|path)\b.*\bdo\s*(?:\|[^|]*\|\s*)?$/
/** The same for one gem, in either way of writing an option. */
const CHECKOUT_OPTION = /(?:\b(?:path|git|github|gist|bitbucket|branch):|:(?:path|git|github|gist|bitbucket|branch)\s*=>)/
const SOURCE_OPTION = /(?:\bsource:|:source\s*=>)\s*[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027]/

/** Leave out RubyGems itself, which needs no mention. */
function otherThanRubyGems(source: string | undefined): string | undefined {
  return source && URL.canParse(source) && /^(?:www\.)?rubygems\.org$/.test(new URL(source).hostname) ? undefined : source
}

/** A block of a Gemfile, with what it says about the gems in it. */
interface GemfileBlock {
  group?: string
  source?: string
  isCheckout?: boolean
}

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
    const blockStack: GemfileBlock[] = []
    let defaultSource: string | undefined

    // Comments first: a commented-out gem line is not a dependency. A trailing
    // comma then goes on with the options on the next line.
    const lines = content.split('\n').map(line => line.replace(/#.*$/, '')).join('\n').replace(/,[ \t]*\r?\n\s*/g, ', ')
    for (const withoutComment of lines.split('\n')) {

      if (isGemspec) {
        const specMatch = GEMSPEC_LINE.exec(withoutComment)
        const constraints = joinConstraints(specMatch?.[3])
        if (specMatch?.[2] && constraints) {
          dependencies.push({
            name: specMatch[2],
            currentVersion: constraints,
            section: specMatch[1] === 'development_' ? 'devDependencies' : 'dependencies',
            file,
          })
        }
        continue
      }

      const groupOpen = GROUP_OPEN.exec(withoutComment)
      if (groupOpen) {
        blockStack.push({ group: groupOpen[1].replace(/[:\u0027\u0022,\s]/g, '') || 'default' })
        continue
      }

      const source = SOURCE_LINE.exec(withoutComment)?.[1]
      if (source && !/\bdo\s*$/.test(withoutComment)) {
        defaultSource = source
        continue
      }

      if (BLOCK_END.test(withoutComment)) {
        blockStack.pop()
        continue
      }

      if (OTHER_BLOCK_OPEN.test(withoutComment) && !/\bend\s*$/.test(withoutComment)) {
        blockStack.push({ source, isCheckout: CHECKOUT_OPEN.test(withoutComment) })
        continue
      }

      const match = GEM_LINE.exec(withoutComment)
      if (!match?.[1])
        continue

      // A gem with no constraint floats to whatever bundler resolves.
      const constraints = joinConstraints(match[2]) || '*'

      // Path and git gems are not from RubyGems.
      if (CHECKOUT_OPTION.test(withoutComment) || blockStack.some(block => block.isCheckout))
        continue

      const registry = otherThanRubyGems(
        SOURCE_OPTION.exec(withoutComment)?.[1] ?? blockStack.findLast(block => block.source)?.source ?? defaultSource,
      )
      dependencies.push({
        name: match[1],
        currentVersion: constraints,
        section: blockStack.findLast(block => block.group)?.group ?? 'dependencies',
        file,
        ...(registry ? { registry } : {}),
      })
    }

    return dependencies
  },

  async latest(dependency: EcosystemDependency, options: LatestOptions = {}): Promise<VersionInfo | null> {
    const base = (options.registryUrl ?? 'https://rubygems.org').replace(/\/+$/, '')
    if (!isQueryableUrl(base))
      throw new Error('its source needs a login')
    const versions = await fetchRegistryJson<Array<{
      number?: string
      created_at?: string
      prerelease?: boolean
      yanked?: boolean
    }>>(`${base}/api/v1/versions/${encodeURIComponent(dependency.name)}.json`)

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
      versions: usable.map(entry => ({
        version: entry.number!,
        ...(entry.created_at ? { publishedAt: new Date(entry.created_at) } : {}),
      })),
      ...(newest.created_at ? { publishedAt: new Date(newest.created_at) } : {}),
      homepage: `${base}/gems/${dependency.name}`,
    }
  },

  rewriteConstraint: (constraint, version) => rewriteConstraint(constraint, version, compareNumeric),

  applyUpdate(content: string, update: EcosystemUpdate): string {
    const replacement = update.constraint ?? rewriteConstraint(update.currentVersion, floorOf(update.newVersion) ?? update.newVersion, compareNumeric)
    if (!replacement)
      return content

    const name = escapeRegex(update.name)
    const declaration = new RegExp(
      `^(\\s*(?:gem\\s+|\\w+\\.add_(?:runtime_|development_)?dependency\\s*\\(?\\s*)[\\u0022\\u0027]${name}[\\u0022\\u0027])((?:\\s*,\\s*[\\u0022\\u0027][^\\u0022\\u0027]+[\\u0022\\u0027](?!\\s*=>))+)`,
      'gm',
    )

    return content.replace(declaration, (line, declared: string, constraints: string) => {
      if (joinConstraints(constraints) !== update.currentVersion)
        return line

      if (update.constraint)
        return `${declared}, ${constraints.match(/["']/)![0]}${update.constraint}${constraints.at(-1)}`

      const clauses = replacement.split(',').map(clause => clause.trim())
      return `${declared}${constraints.replace(/([\u0022\u0027])[^\u0022\u0027]+\1/g, (_, quote) => `${quote}${clauses.shift()}${quote}`)}`
    })
  },

  async postWrite(dir: string): Promise<{ regenerated: string[], note?: string }> {
    return regenerateWith(dir, [{ lockfile: 'Gemfile.lock', command: ['bundle', 'lock'] }])
  },

  osvEcosystem: 'RubyGems',
  compareVersions: compareNumeric,
  updateType: numericUpdateType,
}
