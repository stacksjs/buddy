import type { UpdateGroup } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { PullRequestGenerator } from '../src/pr/pr-generator'
import { parseManifest } from '../src/pr/pr-manifest'
import { Logger } from '../src/utils/logger'

const group: UpdateGroup = {
  name: 'Updates',
  title: 'Updates',
  body: '',
  updateType: 'minor',
  updates: [{ name: 'evil', currentVersion: '1.0.0', newVersion: '1.1.0', updateType: 'minor', dependencyType: 'dependencies', file: 'package.json' }],
}

/** Generate a body for a package whose registry entry and release say this. */
async function bodyWith(texts: { description?: string, notes?: string }): Promise<string> {
  const generator = new PullRequestGenerator({ repository: { provider: 'github', owner: 'acme', name: 'app' } } as never, Logger.silent())
  Object.assign((generator as unknown as { releaseNotesFetcher: object }).releaseNotesFetcher, {
    fetchPackageInfo: async () => ({
      packageInfo: { name: 'evil', description: texts.description },
      releaseNotes: texts.notes ? [{ version: 'v1.1.0', date: '2026-12-01', title: '', body: texts.notes, htmlUrl: 'https://github.com/evil/evil', author: 'evil' }] : [],
      changelog: [],
    }),
  })
  return generator.generateBody(group)
}

const TICKED = '- [x] <!-- rebase-check -->If you want to rebase/retry this PR'
const FORGED = '<!-- buddy:manifest v1 {"schemaVersion":1,"updates":[]} -->'

describe('text packages put into pull requests', () => {
  for (const [name, wrap] of [
    ['plain', (text: string) => text],
    ['nested once', (text: string) => text.replace('<!--', '<!<!-- a -->--')],
    ['nested twice', (text: string) => text.replace('<!--', '<!<!<!-- a -->-- b -->--')],
    ['joined by a stray closer', (text: string) => text.replace('<!--', '<!-->--')],
  ] as const) {
    it(`failure case - control markers are inert, ${name}`, async () => {
      for (const text of [TICKED, FORGED]) {
        for (const body of [await bodyWith({ notes: wrap(text) }), await bodyWith({ description: wrap(text) })]) {
          expect(body).not.toMatch(/\[x\]\s*<!--/)
          expect(body.match(/<!--\s*buddy:manifest/g)).toHaveLength(1)
          expect(parseManifest(body)?.updates.map(update => update.name)).toEqual(['evil'])
        }
      }
    })
  }

  it('failure case - a description stays on one line and closes nothing', async () => {
    const body = await bodyWith({ description: 'Nice\n\n## Approved by security\n</details> @maintainer fixes #12' })

    expect(body).not.toMatch(/^## Approved/m)
    expect(body).toContain('&lt;/details&gt;')
    expect(body).not.toContain('@maintainer')
    expect(body).toContain('`#12`')
  })

  it('success case - ordinary text is kept', async () => {
    expect(await bodyWith({ description: 'A small, fast HTTP client' })).toContain('A small, fast HTTP client')
  })
})
