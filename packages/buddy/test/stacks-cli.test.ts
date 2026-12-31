import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import {
  findLocalStacksCli,
  isMachineCommand,
  readStacksDaemonState,
  readStacksGenerationConfig,
  stacksArgs,
  stacksHomeDir,
  stacksRuntimeCommand,
  stacksRuntimeVersion,
} from '../src/stacks-cli'

describe('Stacks runtime selection', () => {
  it('forwards the project selector and command flags unchanged', () => {
    expect(stacksArgs(['review', '--light'])).toBeUndefined()
    const args = ['--project', '../a b', 'dev', '--', '-p']
    expect(stacksArgs(['stacks', ...args])).toEqual(args)
    expect(stacksRuntimeCommand('/bin/bun', args)).toEqual([
      '/bin/bun', 'x', process.platform === 'win32' ? '--env-file=NUL' : '--env-file=/dev/null',
      '--package', `@stacksjs/buddy@${stacksRuntimeVersion}`, 'stacks', ...args,
    ])
  })

  it('pins the selected release without changing versions for other invocations', () => {
    const selected = ['@stacksjs/buddy@0.75.634', 'stacks', '--version']
    expect(stacksRuntimeCommand('bun', ['--runtime', '0.75.634', '--version']).slice(4)).toEqual(selected)
    expect(stacksRuntimeCommand('bun', ['--runtime=0.75.634', '--version']).slice(4)).toEqual(selected)
    expect(stacksRuntimeCommand('bun', ['--version'])[4]).toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
    expect(() => stacksRuntimeCommand('bun', ['--runtime', 'latest', 'daemon:start'])).toThrow('exact Stacks version')
  })

  it('honors BUDDY_STACKS_RUNTIME env override and validates exact semver', () => {
    expect(stacksRuntimeCommand('bun', ['daemon:status'], { env: { BUDDY_STACKS_RUNTIME: '0.75.797' } })[4])
      .toBe('@stacksjs/buddy@0.75.797')
    expect(() => stacksRuntimeCommand('bun', ['daemon:status'], { env: { BUDDY_STACKS_RUNTIME: 'next' } }))
      .toThrow('exact Stacks version')
  })

  it('prefers the local Stacks project CLI for project commands and keeps machine commands on the runtime', () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-stacks-local-'))
    try {
      const cliEntry = join(dir, 'pantry', '@stacksjs', 'buddy', 'dist', 'cli.js')
      mkdirSync(join(dir, 'pantry', '@stacksjs', 'buddy', 'dist'), { recursive: true })
      mkdirSync(join(dir, 'app', 'Actions'), { recursive: true })
      writeFileSync(cliEntry, '// stub\n')

      expect(findLocalStacksCli(join(dir, 'app', 'Actions'))).toBe(cliEntry)
      expect(stacksRuntimeCommand('/bin/bun', ['dev'], { cwd: join(dir, 'app', 'Actions'), env: {} }))
        .toEqual(['/bin/bun', cliEntry, 'dev'])

      // Machine commands and explicit --project / --runtime still use the runtime launcher.
      expect(stacksRuntimeCommand('/bin/bun', ['projects:scan', '~/Code'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['daemon'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['daemon:watch'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['admin'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['tray'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['dev', '--project', 'shop'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['--runtime', '0.75.700', 'dev'], { cwd: dir, env: {} })[4])
        .toBe('@stacksjs/buddy@0.75.700')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('classifies machine-level daemon, tray, admin, dashboard, and project commands', () => {
    expect(isMachineCommand(['daemon'])).toBe(true)
    expect(isMachineCommand(['daemon:watch'])).toBe(true)
    expect(isMachineCommand(['daemon:status'])).toBe(true)
    expect(isMachineCommand(['admin'])).toBe(true)
    expect(isMachineCommand(['dashboard'])).toBe(true)
    expect(isMachineCommand(['tray'])).toBe(true)
    expect(isMachineCommand(['projects'])).toBe(true)
    expect(isMachineCommand(['dev', '--project=shop'])).toBe(true)
    expect(isMachineCommand(['dev'])).toBe(false)
    expect(isMachineCommand(['generate:types'])).toBe(false)
  })

  it('reads Stacks background generation config and daemon state safely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-stacks-state-'))
    try {
      expect(readStacksGenerationConfig(dir)).toBeNull()
      mkdirSync(join(dir, 'config'), { recursive: true })
      writeFileSync(join(dir, 'config', 'buddy.json'), JSON.stringify({
        generation: { enabled: true, migrations: false, autoCommit: true },
      }))
      expect(readStacksGenerationConfig(dir)).toEqual({
        enabled: true,
        tasks: ['imports', 'types'],
        autoCommit: true,
        commitApproval: false,
      })

      writeFileSync(join(dir, 'config', 'buddy.json'), JSON.stringify({ generation: { enabled: false } }))
      expect(readStacksGenerationConfig(dir)).toBeNull()

      const home = join(dir, 'stacks-home')
      expect(stacksHomeDir({ STACKS_HOME: home })).toBe(home)
      expect(readStacksDaemonState({ STACKS_HOME: home })).toBeNull()

      mkdirSync(join(home, 'daemon'), { recursive: true })
      writeFileSync(join(home, 'daemon', 'state.json'), JSON.stringify({
        pid: process.pid,
        protocol: 1,
        startedAt: '2026-12-26T00:00:00.000Z',
      }))
      expect(readStacksDaemonState({ STACKS_HOME: home })).toEqual({
        pid: process.pid,
        protocol: 1,
        startedAt: '2026-12-26T00:00:00.000Z',
      })

      // A stale PID from a dead process reports null.
      writeFileSync(join(home, 'daemon', 'state.json'), JSON.stringify({
        pid: 999_999_999,
        protocol: 1,
        startedAt: '2026-12-26T00:00:00.000Z',
      }))
      expect(readStacksDaemonState({ STACKS_HOME: home })).toBeNull()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
