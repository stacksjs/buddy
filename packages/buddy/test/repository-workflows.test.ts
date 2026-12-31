import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { version } from '../package.json'
import { releaseMistake } from '../scripts/check-release'
import { audit } from '../src/security/engine'

const ROOT = join(import.meta.dir, '../../..')
const files = [...new Bun.Glob('.github/workflows/*.{yml,yaml}').scanSync({ cwd: ROOT, dot: true })].sort()

interface Workflow {
  jobs: Record<string, { needs?: string | string[] } & Record<string, unknown>>
}

/**
 * GitHub rejects a whole workflow over one job that does not exist, and all it
 * shows for it is a failed run without a log.
 */
describe('the workflows of this repository', () => {
  it('success case - are found', () => {
    expect(files).toContain('.github/workflows/buddy.yml')
  })

  it.each(files)('success case - %s only names jobs it has', async (file) => {
    const { jobs } = Bun.YAML.parse(await Bun.file(join(ROOT, file)).text()) as Workflow

    for (const [name, job] of Object.entries(jobs)) {
      const needs = [job.needs ?? []].flat()
      const read = [...JSON.stringify(job).matchAll(/\bneeds\.([\w-]+)\./g)].map(match => match[1]!)
      expect({ name, unknown: needs.filter(needed => !(needed in jobs)) }).toEqual({ name, unknown: [] })
      expect({ name, undeclared: read.filter(needed => !needs.includes(needed)) }).toEqual({ name, undeclared: [] })
    }
  })

  it('success case - pass the scan Buddy does of others', async () => {
    const { findings } = await audit(ROOT, { ignorePaths: ['test/**'] })
    expect(findings.map(({ ruleId, file, message }) => `${file} ${ruleId}: ${message}`)).toEqual([
      // What lets npm say which commit a release was built from.
      expect.stringContaining('.github/workflows/release.yml excessive-permissions: job `npm` grants `id-token: write`'),
    ])
  })

  it('success case - the action runs the release it is part of', async () => {
    const step = (Bun.YAML.parse(await Bun.file(join(ROOT, 'action/action.yml')).text()) as { runs: { steps: Array<{ run?: string }> } }).runs.steps.at(-1)!
    const bin = mkdtempSync(join(tmpdir(), 'buddy-action-'))
    writeFileSync(join(bin, 'bunx'), '#!/bin/sh\necho "$1"\n', { mode: 0o755 })
    const run = (BUDDY_VERSION: string): string => Bun.spawnSync(['bash', '-c', step.run!], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: bin, GITHUB_ACTION_PATH: join(ROOT, 'action'), BUDDY_PROMPT: 'Hi', BUDDY_PROMPT_FILE: '', BUDDY_OUTPUT_SCHEMA: '', BUDDY_MODEL: '', BUDDY_RETRIES: '2', BUDDY_VERBOSE: '', BUDDY_VERSION },
    }).stdout.toString().trim()

    expect(run('')).toBe(`@buddysh/buddy@${version}`)
    expect(run('0.11.0')).toBe('@buddysh/buddy@0.11.0')
    rmSync(bin, { recursive: true, force: true })
  })

  it('success case - a release is checked before it is published', async () => {
    const { jobs } = Bun.YAML.parse(await Bun.file(join(ROOT, '.github/workflows/release.yml')).text()) as Workflow
    expect(jobs.npm!.needs).toBe('check')
    for (const command of ['scripts/check-release.ts', 'bun run lint', 'typecheck', 'check:docs', 'bun test'])
      expect(JSON.stringify(jobs.check)).toContain(command)
  })
})

describe('what may be released', () => {
  const tag = { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: `v${version}` }

  it('success case - the tagged version, from main', () => {
    expect(releaseMistake(tag, true)).toBeUndefined()
  })

  it('failure case - nothing else', () => {
    expect(releaseMistake({ GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main' }, true)).toContain('not a tag')
    expect(releaseMistake({ ...tag, GITHUB_REF_NAME: 'v0.0.1' }, true)).toContain(`package.json says ${version}`)
    expect(releaseMistake(tag, false)).toContain('not on main')
  })
})
