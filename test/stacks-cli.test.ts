import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { findLocalStacksCli, stacksArgs, stacksRuntimeCommand, stacksRuntimeVersion } from '../src/stacks-cli'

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
      expect(stacksRuntimeCommand('/bin/bun', ['dev', '--project', 'shop'], { cwd: dir, env: {} })[4])
        .toBe(`@stacksjs/buddy@${stacksRuntimeVersion}`)
      expect(stacksRuntimeCommand('/bin/bun', ['--runtime', '0.75.700', 'dev'], { cwd: dir, env: {} })[4])
        .toBe('@stacksjs/buddy@0.75.700')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
