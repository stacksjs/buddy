import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diagnose } from '../src/doctor'
import type { BuddyConfig } from '../src/types'

const baseConfig: BuddyConfig = {
  repository: { owner: 'stacksjs', name: 'example', provider: 'github' },
}

function makeStacksDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-doctor-stacks-'))
  mkdirSync(join(dir, 'config'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { stacks: '^0.76.0' } }))
  writeFileSync(join(dir, 'buddy'), '#!/bin/sh\n')
  return dir
}

describe('doctor stacks watcher check', () => {
  it('omits the stacks watcher check outside Stacks repositories', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-doctor-plain-'))
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'plain' }))
      const report = await diagnose(baseConfig, { cwd: dir, env: {}, hasCommand: async () => true })
      expect(report.checks.find(check => check.name === 'stacks watcher')).toBeUndefined()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('warns with remediation when config/buddy.json has not enabled generation', async () => {
    const dir = makeStacksDir()
    try {
      const report = await diagnose(baseConfig, { cwd: dir, env: {}, hasCommand: async () => true, daemonState: null })
      const check = report.checks.find(c => c.name === 'stacks watcher')
      expect(check?.status).toBe('warn')
      expect(check?.remediation).toContain('buddy stacks daemon:watch')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('warns when generation is enabled but the Stacks daemon is not running', async () => {
    const dir = makeStacksDir()
    try {
      writeFileSync(join(dir, 'config', 'buddy.json'), JSON.stringify({ generation: { enabled: true } }))
      const report = await diagnose(baseConfig, { cwd: dir, env: {}, hasCommand: async () => true, daemonState: null })
      const check = report.checks.find(c => c.name === 'stacks watcher')
      expect(check?.status).toBe('warn')
      expect(check?.detail).toContain('imports, migrations, types')
      expect(check?.remediation).toContain('buddy stacks daemon:start')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports ok when generation is enabled and the Stacks daemon is active', async () => {
    const dir = makeStacksDir()
    try {
      writeFileSync(join(dir, 'config', 'buddy.json'), JSON.stringify({ generation: { enabled: true, migrations: false } }))
      const report = await diagnose(baseConfig, {
        cwd: dir,
        env: {},
        hasCommand: async () => true,
        daemonState: { pid: 4242, protocol: 1, startedAt: '2026-12-26T00:00:00.000Z' },
      })
      const check = report.checks.find(c => c.name === 'stacks watcher')
      expect(check?.status).toBe('ok')
      expect(check?.detail).toContain('imports, types')
      expect(check?.detail).toContain('pid 4242')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
