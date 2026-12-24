import type { FileChange } from '../src/types'
import type { BaseSnapshot } from '../src/utils/worktree'
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Buddy } from '../src/buddy'
import { mergeManifest } from '../src/upgrades/manifest'
import * as wire from '../src/upgrades/wire'

const generated = '{\n  "dependencies": { "eslint": "^9.0.0", "react": "18.2.0" }\n}\n'

describe('mergeManifest', () => {
  it('success case - keeps additions, removals and formatting', () => {
    const migrated = '{\n    "scripts": { "lint": "eslint ." },\n    "dependencies": { "eslint": "^9.0.0", "@eslint/js": "^9.0.0" }\n}\n'
    expect(mergeManifest(generated, migrated)).toBe(migrated)
  })

  it('success case - puts back the versions of the pull request', () => {
    expect(mergeManifest(generated, '{ "dependencies": { "eslint": "^10.0.0", "react": "17.0.0" } }'))
      .toBe('{ "dependencies": { "eslint": "^9.0.0", "react": "18.2.0" } }')
  })

  it('failure case - a manifest that is no longer JSON is not used', () => {
    expect(mergeManifest(generated, '{ oops')).toBe(generated)
  })
})

describe('what a migration contributes', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'buddy-migrated-'))
  })

  afterEach(async () => {
    mock.restore()
    await rm(root, { recursive: true, force: true })
  })

  it('success case - manifest edits ship, and edits to other generated files are named', async () => {
    spyOn(wire, 'analyzeGroupMajors').mockResolvedValue({
      report: 'report',
      draft: false,
      skipped: [],
      results: [{ update: {} as never, result: { plan: null, report: '', draft: false, status: 'migrated', outcome: { applied: true, verified: true, changedFiles: ['package.json', 'bun.lock', 'Dockerfile', 'eslint.config.js', 'old.js'], unresolved: [] } } }],
    })
    await Bun.write(join(root, 'package.json'), generated.replace('"react"', '"@eslint/js": "^9.0.0", "react"'))
    await Bun.write(join(root, 'Dockerfile'), 'FROM node:24\nRUN something\n')
    await Bun.write(join(root, 'eslint.config.js'), 'export default []\n')

    const buddy = new Buddy({ verbose: false, repository: { provider: 'github', owner: 'o', name: 'r', baseBranch: 'main' } }, root) as unknown as {
      migrateMajors: (updates: never[], manifests: FileChange[], snapshot: BaseSnapshot) => Promise<{ report: string, draft: boolean, migrated: FileChange[] }>
    }
    const result = await buddy.migrateMajors([], [
      { path: 'package.json', content: generated, type: 'update' },
      { path: 'Dockerfile', content: 'FROM node:24\n', type: 'update' },
    ], { path: root, isolated: true, reset: async () => {} })

    expect(result.migrated.map(({ path, type }) => `${type} ${path}`)).toEqual(['update package.json', 'create eslint.config.js', 'delete old.js'])
    expect(result.migrated[0]!.content).toContain('@eslint/js')
    expect(result.draft).toBe(true)
    expect(result.report).toContain('also edited `Dockerfile`')
  })
})
