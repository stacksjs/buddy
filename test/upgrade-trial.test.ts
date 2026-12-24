import type { AiClient } from '../src/ai/types'
import type { BuddyConfig, PackageUpdate } from '../src/types'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpgradeTrial } from '../src/upgrades/verify'
import { analyzeGroupMajors } from '../src/upgrades/wire'
import { Logger } from '../src/utils/logger'

const UNISOLATED = { allowUnisolatedCommands: true }
let root: string

/** A project depending on a local package, whose tests need its first version. */
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-upgrade-trial-')))
  for (const version of ['1.0.0', '2.0.0']) {
    const dir = join(root, 'vendor', version)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'greeter', version, main: 'index.js' }))
    writeFileSync(join(dir, 'index.js'), version === '1.0.0' ? 'exports.hello = () => "hi"' : 'exports.greet = () => "hi"')
  }
  writeFileSync(join(root, 'package.json'), manifest('1.0.0'))
  writeFileSync(join(root, 'check.js'), 'if (require("greeter").hello() !== "hi") process.exit(1)')
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function manifest(version: string): string {
  return JSON.stringify({
    name: 'app',
    scripts: { test: 'bun check.js' },
    dependencies: { greeter: `file:./vendor/${version}` },
  })
}

function major(overrides: Partial<PackageUpdate> = {}): PackageUpdate {
  return {
    name: 'greeter',
    currentVersion: '1.0.0',
    newVersion: '2.0.0',
    updateType: 'major',
    dependencyType: 'dependencies',
    file: 'package.json',
    ...overrides,
  }
}

const plan = { changes: [{ description: 'renamed', action: 'rename', affectedFiles: [], automatable: true }], confidence: 'high', effort: 1, risks: [] }

const upgraded = () => [{ path: 'package.json', content: manifest('2.0.0'), type: 'update' as const }]

describe('trying an upgrade out', () => {
  it('failure case - tests run against the new version, not the installed one', async () => {
    const verification = await createUpgradeTrial(root, [major()], upgraded(), UNISOLATED).verify()

    expect(verification).toMatchObject({ ran: true, passed: false })
    expect(readFileSync(join(root, 'node_modules/greeter/index.js'), 'utf8')).toContain('greet')
  }, 30_000)

  it('success case - passes once the code is migrated', async () => {
    writeFileSync(join(root, 'check.js'), 'if (require("greeter").greet() !== "hi") process.exit(1)')

    expect(await createUpgradeTrial(root, [major()], upgraded(), UNISOLATED).verify()).toMatchObject({ ran: true, passed: true })
  }, 30_000)

  it('failure case - an install that fails says so instead of testing the old version', async () => {
    const missing = [{ path: 'package.json', content: manifest('3.0.0'), type: 'update' as const }]
    const verification = await createUpgradeTrial(root, [major()], missing, UNISOLATED).verify()

    expect(verification.ran).toBe(false)
    expect(verification.reason).toContain('failed with the new version')
  }, 30_000)

  it('success case - keeps what the migration added to the manifest, but not other versions', async () => {
    const trial = createUpgradeTrial(root, [major()], upgraded(), UNISOLATED)
    expect(await trial.install()).toBeNull()
    writeFileSync(join(root, 'package.json'), JSON.stringify({ ...JSON.parse(manifest('1.0.0')), scripts: { test: 'bun new-check.js' } }))
    writeFileSync(join(root, 'new-check.js'), 'if (require("greeter").greet() !== "hi") process.exit(1)')

    expect(await trial.verify()).toMatchObject({ ran: true, passed: true })
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))).toMatchObject({
      scripts: { test: 'bun new-check.js' },
      dependencies: { greeter: 'file:./vendor/2.0.0' },
    })
  }, 30_000)

  it('edge case - a major of another ecosystem does not keep the rest from being tested', async () => {
    const trial = createUpgradeTrial(root, [major({ name: 'monolog', file: 'composer.json' }), major()], upgraded(), UNISOLATED)
    expect(await trial.verify()).toMatchObject({ ran: true, passed: false })
  }, 30_000)

  it('edge case - a package Buddy cannot install is not tested', async () => {
    const trial = createUpgradeTrial(root, [major({ file: 'composer.json' })], [], UNISOLATED)

    expect(await trial.install()).toContain('only install JavaScript')
  })

  it('edge case - majors that ship together are tested once, after both are migrated', async () => {
    const steps: string[] = []
    const outcome = await analyzeGroupMajors({
      updates: [major(), major({ name: 'other' })],
      config: { ai: { majorUpgrades: { enabled: true, autoMigrate: true } } } as BuddyConfig,
      workspace: join(root, 'vendor'),
      baseBranch: 'main',
      files: [],
      ai: { complete: async () => ({ text: '', json: plan, toolCalls: [], stopReason: 'end' }) } as unknown as AiClient,
      fetchReleases: async () => [],
      agent: (async () => {
        steps.push('migrate')
        return { output: '', stopReason: 'completed', transcript: [], outputTokens: 1, toolCalls: 1 }
      }) as never,
      trial: () => ({
        install: async () => {
          steps.push('install')
          return null
        },
        verify: async () => {
          steps.push('test')
          return { ran: true, passed: true, output: '' }
        },
      }),
      logger: Logger.silent(),
    })

    expect(steps).toEqual(['install', 'migrate', 'migrate', 'test'])
    expect(outcome.results.map(entry => entry.result.status)).toEqual(['migrated', 'migrated'])
  })

  it('edge case - every major is credited with its changes to a file they share', async () => {
    writeFileSync(join(root, '.gitignore'), 'node_modules\n')
    await Bun.$`git init -q && git add . && git -c user.name=t -c user.email=t@t commit -qm init`.cwd(root).quiet()
    let edits = 0
    const outcome = await analyzeGroupMajors({
      updates: [major(), major({ name: 'other' }), major({ name: 'idle' }), major({ name: 'monolog', file: 'composer.json' })],
      config: { ai: { majorUpgrades: { enabled: true, autoMigrate: true } } } as BuddyConfig,
      workspace: root,
      baseBranch: 'main',
      files: [],
      ai: { complete: async () => ({ text: '', json: plan, toolCalls: [], stopReason: 'end' }) } as unknown as AiClient,
      fetchReleases: async () => [],
      agent: (async (_: unknown, { task }: { task: string }) => {
        if (!task.includes('idle'))
          writeFileSync(join(root, 'check.js'), `// ${++edits}`)
        return { output: '', stopReason: 'completed', transcript: [], outputTokens: 1, toolCalls: 1 }
      }) as never,
      trial: () => ({ install: async () => null, verify: async () => ({ ran: true, passed: true, output: '' }) }),
      logger: Logger.silent(),
    })

    expect(outcome.results.map(({ update, result }) => [update.name, result.status, result.outcome?.changedFiles])).toEqual([
      ['greeter', 'migrated', ['check.js']],
      ['other', 'migrated', ['check.js']],
      ['idle', 'migrated', []],
      ['monolog', 'unverified', ['check.js']],
    ])
  })
})
