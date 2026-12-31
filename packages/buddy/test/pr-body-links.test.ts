import type { BuddyConfig, PackageUpdate, UpdateGroup } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { PullRequestGenerator } from '../src/pr/pr-generator'
import { Logger } from '../src/utils/logger'
import { balanceDetails, truncateMarkdown } from '../src/utils/markdown'

const update = (overrides: Partial<PackageUpdate> = {}): PackageUpdate => ({
  name: 'pkg',
  currentVersion: '1.0.0',
  newVersion: '1.1.0',
  updateType: 'minor',
  dependencyType: 'dependencies',
  file: 'package.json',
  ...overrides,
})

const groupOf = (...updates: PackageUpdate[]): UpdateGroup => ({ name: 'Updates', title: 'Updates', body: '', updateType: 'minor', updates })

/** What the registry and the package's releases say. */
interface Package {
  repository?: string
  notes?: string
  author?: string
}

function generatorFor(config: BuddyConfig, about: Package = {}): PullRequestGenerator {
  const generator = new PullRequestGenerator(config, Logger.silent())
  Object.assign((generator as unknown as { releaseNotesFetcher: object }).releaseNotesFetcher, {
    fetchPackageInfo: async (name: string) => ({
      packageInfo: { name, repository: about.repository ? { type: 'git', url: about.repository } : undefined },
      releaseNotes: about.notes ? [{ version: 'v1.1.0', date: '2026-12-01', title: '', body: about.notes, htmlUrl: 'https://github.com/a/b/releases/tag/v1.1.0', author: about.author }] : [],
    }),
  })
  return generator
}

const repository = { provider: 'github', owner: 'acme', name: 'app' } as const

describe('what a pull request says about itself', () => {
  it.each([
    ['4.1.0', 'v4.1.0'],
    ['v4', 'v4'],
    ['^18.2.0', 'v18.2.0'],
    ['22-alpine', 'v22-alpine'],
    ['bookworm', 'bookworm'],
    ['11bd71901bbe5b1630ceea73d27597364c9af683', '11bd71901bbe5b1630ceea73d27597364c9af683'],
  ])('success case - names version %s as %s in its title', (newVersion, expected) => {
    expect(generatorFor({ repository }).generateTitle(groupOf(update({ newVersion })))).toBe(`chore(deps): update dependency pkg to ${expected}`)
  })

  it('success case - names the schedule that applies to it', async () => {
    const generator = generatorFor({ repository, packages: { strategy: 'all', rules: [
      { matchPackages: ['pkg'], schedule: 'before 6am on monday', scheduleTimezone: 'Europe/Berlin' },
      { matchPackages: ['other'], schedule: 'on sunday' },
    ] } })
    expect(await generator.generateBody(groupOf(update()))).toContain('**Schedule**: Branch creation and automerge `before 6am on monday` (Europe/Berlin), as your package rules say.')
    expect(await generator.generateBody(groupOf(update({ name: 'free' })))).toContain('at any time (no schedule defined)')
  })
})

describe('links in a pull request', () => {
  it.each([
    [{ ...repository }, 'https://github.com/acme/app/blob/main/apps/%5Bid%5D/build.zig.zon'],
    [{ ...repository, provider: 'gitlab', apiUrl: 'https://gitlab.acme.com/api/v4' }, 'https://gitlab.acme.com/acme/app/-/blob/main/apps/%5Bid%5D/build.zig.zon'],
    [{ ...repository, provider: 'bitbucket' }, 'https://bitbucket.org/acme/app/src/main/apps/%5Bid%5D/build.zig.zon'],
    [{ ...repository, apiUrl: 'https://api.acme.ghe.com' }, 'https://acme.ghe.com/acme/app/blob/main/apps/%5Bid%5D/build.zig.zon'],
  ])('success case - a file is linked on the host it is on (%j)', async (target, link) => {
    const file = update({ name: 'zap', dependencyType: 'zig-dependencies', file: 'apps/[id]/build.zig.zon' })
    expect(await generatorFor({ repository: target } as BuddyConfig).generateBody(groupOf(file))).toContain(`(${link})`)
  })

  it.each([
    ['git+https://gitlab.com/group/sub/repo.git', '[View Release Notes](https://gitlab.com/group/sub/repo/-/releases)'],
    ['git@github.com:owner/repo.git', '[View Release Notes](https://github.com/owner/repo/releases)'],
    ['github:owner/repo', '[View Release Notes](https://github.com/owner/repo/releases)'],
    ['https://github.com/owner/repo/tree/main/packages/pkg', '([source](https://github.com/owner/repo/tree/HEAD))'],
    ['https://codeberg.org/owner/repo', '[View Source](https://codeberg.org/owner/repo)'],
  ])('success case - %s is linked where it is hosted', async (declared, link) => {
    const body = await generatorFor({ repository }, { repository: declared }).generateBody(groupOf(update()))
    expect(body).toContain(link)
    expect(body).not.toContain('CHANGELOG.md')
  })

  it('edge case - an action in a directory links to its repository, and a bot to its app', async () => {
    const action = update({ name: 'github/codeql-action/init', dependencyType: 'github-actions', file: '.github/workflows/ci.yml' })
    expect(await generatorFor({ repository }).generateBody(groupOf(action))).toContain('](https://github.com/github/codeql-action)')
    expect(await generatorFor({ repository }, { notes: 'x', author: 'renovate[bot]' }).generateBody(groupOf(update()))).toContain('[renovate\\[bot\\]](https://github.com/apps/renovate)')
  })

  it('success case - release notes reference nobody\'s issues, and their links still work', async () => {
    const notes = [
      'Fixes #1, GH-45 and owner/repo#2',
      '[#77](https://github.com/owner/repo/pull/77) by a contributor',
      'See https://github.com/owner/repo/issues/3#issuecomment-1 and [#5]',
      'Color &#123; and `#9` stay',
    ].join('\n')
    const body = await generatorFor({ repository }, { notes }).generateBody(groupOf(update()))

    expect(body).toContain('Fixes `#1`, `GH-45` and `owner/repo#2`')
    expect(body).toContain('[#77](https://redirect.github.com/owner/repo/pull/77) by')
    expect(body).toContain('See `owner/repo#3` and [`#5`]')
    expect(body).toContain('Color &#123; and `#9` stay')
  })

  it('edge case - notes that open a section, or are cut inside one, leave it closed', async () => {
    const notes = `<details>\n<summary>All changes</summary>\n\n${'- a change\n'.repeat(400)}</details>`
    const body = await generatorFor({ repository }, { notes }).generateBody(groupOf(update()))

    expect(body.match(/<details>/g)!.length).toBe(body.match(/<\/details>/g)!.length)
    expect(body).toContain('*[View full release notes](https://github.com/a/b/releases/tag/v1.1.0)*')
  })

  it('edge case - a group without release notes has no heading for them', async () => {
    const image = update({ name: 'node', dependencyType: 'docker-image', file: 'Dockerfile' })
    expect(await generatorFor({ repository }).generateBody(groupOf(image))).not.toContain('### Release Notes')
  })

  it('success case - says whether it will merge by itself', async () => {
    const bodyFor = (config: BuddyConfig): Promise<string> => generatorFor({ repository, ...config }).generateBody(groupOf(update()))
    expect(await bodyFor({ pullRequest: { autoMerge: { enabled: true, strategy: 'rebase', conditions: ['patch-only'] } } })).toContain('**Automerge**: Enabled (rebase) for updates that are `patch-only`')
    const packages: BuddyConfig['packages'] = { strategy: 'all', rules: [{ autoMerge: true }] }
    expect(await bodyFor({ packages, pullRequest: { autoMerge: { enabled: true, strategy: 'squash' } } })).toContain('**Automerge**: Decided by your package rules')
    // The rule counts for nothing while auto-merge is off.
    expect(await bodyFor({ packages })).toContain('**Automerge**: Disabled by config.')
    expect(await bodyFor({})).toContain('**Automerge**: Disabled by config.')
  })

  it('success case - looks a few packages up at a time', async () => {
    const generator = generatorFor({ repository })
    let running = 0
    let most = 0
    Object.assign((generator as unknown as { releaseNotesFetcher: object }).releaseNotesFetcher, {
      fetchPackageInfo: async (name: string) => {
        most = Math.max(most, ++running)
        await Bun.sleep(1)
        running--
        return { packageInfo: { name }, releaseNotes: [] }
      },
    })
    await generator.generateBody(groupOf(...Array.from({ length: 60 }, (_, index) => update({ name: `pkg-${index}` }))))
    expect(most).toBe(8)
  })
})

describe('truncateMarkdown', () => {
  it('success case - stays within the limit and closes what it cut', () => {
    const text = `<details>\n\n${'line\n'.repeat(100)}\`\`\`ts\n${'code\n'.repeat(300)}\`\`\`\n</details>`
    const cut = truncateMarkdown(text, 1200, 'more')
    expect(cut.length).toBeLessThanOrEqual(1200)
    expect(cut).toMatch(/code\n```\n\n<\/details>\n\nmore$/)
    expect(truncateMarkdown('short', 100)).toBe('short')
  })

  it('edge case - never leaves half a tag or half a character', () => {
    expect(truncateMarkdown(`${'x'.repeat(75)}<summary>${'y'.repeat(99)}`, 102)).toBe(`${'x'.repeat(75)}\n\n…`)
    expect(balanceDetails('a </details> b `<details>`')).toBe('a &lt;/details&gt; b `<details>`')
  })
})
