/**
 * Active JS/TS runtime, typechecker, and Pantry package manager health probe.
 *
 * Surfaces whether Harness is running under the Home runtime (`home`), whether
 * `home tsc` is available, and whether Pantry + lockfiles are healthy.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import process from 'node:process'

export type ActiveRuntimeKind = 'home' | 'bun' | 'node' | 'unknown'

export interface ToolchainProbeCommandResult {
  ok: boolean
  output: string
}

export interface ToolchainProbeDeps {
  execPath: string
  cwd: string
  run: (cmd: string, args: string[]) => ToolchainProbeCommandResult
  exists: (path: string) => boolean
  readFile: (path: string) => string
}

export interface RuntimeToolchainHealth {
  activeRuntime: ActiveRuntimeKind
  activeExecPath: string
  homeAvailable: boolean
  homeVersion: string | null
  homeTscAvailable: boolean
  pantryAvailable: boolean
  pantryVersion: string | null
  pantryLockPresent: boolean
  pantryLockValid: boolean
  bunLockPresent: boolean
  status: 'optimal' | 'degraded'
  notes: string[]
}

const defaultDeps: ToolchainProbeDeps = {
  execPath: process.execPath,
  cwd: process.cwd(),
  run: (cmd, args) => {
    try {
      const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 2500 })
      const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
      return { ok: res.status === 0 && !res.error, output }
    }
    catch {
      return { ok: false, output: '' }
    }
  },
  exists: existsSync,
  readFile: path => readFileSync(path, 'utf8'),
}

export function detectActiveRuntimeKind(execPath = process.execPath): ActiveRuntimeKind {
  const name = basename(execPath).toLowerCase().replace(/\.exe$/u, '')
  if (name === 'home' || name === 'hm' || name.startsWith('home-')) return 'home'
  if (name === 'bun' || name.startsWith('bun-')) return 'bun'
  if (name === 'node' || name.startsWith('node-')) return 'node'
  return 'unknown'
}

export function firstLine(text: string): string | null {
  const line = text.split(/\r?\n/u).map(s => s.trim()).find(Boolean)
  return line || null
}

function validatePantryLock(contents: string): boolean {
  const trimmed = contents.trim()
  if (!trimmed) return false
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      return Boolean(parsed && typeof parsed === 'object')
    }
    catch {
      return false
    }
  }
  return trimmed.includes('version') || trimmed.includes('packages') || trimmed.includes('dependencies')
}

export function probeRuntimeToolchain(overrides: Partial<ToolchainProbeDeps> = {}): RuntimeToolchainHealth {
  const deps: ToolchainProbeDeps = { ...defaultDeps, ...overrides }
  const activeRuntime = detectActiveRuntimeKind(deps.execPath)

  const homeCmd = activeRuntime === 'home' ? deps.execPath : 'home'
  const homeVerRes = deps.run(homeCmd, ['--version'])
  const homeAvailable = homeVerRes.ok
  const homeVersion = homeAvailable ? firstLine(homeVerRes.output) : null

  const homeTscRes = homeAvailable ? deps.run(homeCmd, ['tsc', '--version']) : { ok: false, output: '' }
  const homeTscAvailable = homeAvailable && (homeTscRes.ok || homeTscRes.output.toLowerCase().includes('version'))

  const pantryRes = deps.run('pantry', ['--version'])
  const pantryAvailable = pantryRes.ok
  const pantryVersion = pantryAvailable ? firstLine(pantryRes.output) : null

  const pantryLockPath = join(deps.cwd, 'pantry.lock')
  const pantryLockPresent = deps.exists(pantryLockPath)
  let pantryLockValid = false
  if (pantryLockPresent) {
    try {
      pantryLockValid = validatePantryLock(deps.readFile(pantryLockPath))
    }
    catch {
      pantryLockValid = false
    }
  }

  const bunLockPresent = deps.exists(join(deps.cwd, 'bun.lock'))

  const notes: string[] = []
  if (activeRuntime !== 'home') {
    notes.push(`Running on ${activeRuntime}; install Home to run natively on the Home runtime.`)
  }
  if (!homeAvailable) {
    notes.push('Home binary not found on PATH.')
  }
  if (!pantryAvailable) {
    notes.push('Pantry CLI not found on PATH.')
  }
  else if (pantryLockPresent && !pantryLockValid) {
    notes.push('pantry.lock appears empty or malformed; run `pantry install`.')
  }

  const status: 'optimal' | 'degraded' = homeAvailable && pantryAvailable && (!pantryLockPresent || pantryLockValid)
    ? 'optimal'
    : 'degraded'

  return {
    activeRuntime,
    activeExecPath: deps.execPath,
    homeAvailable,
    homeVersion,
    homeTscAvailable,
    pantryAvailable,
    pantryVersion,
    pantryLockPresent,
    pantryLockValid,
    bunLockPresent,
    status,
    notes,
  }
}

export function formatToolchainSummary(health: RuntimeToolchainHealth): string {
  const parts = [
    `runtime=${health.activeRuntime}`,
    health.homeVersion ? `home=${health.homeVersion}` : 'home=missing',
    `home-tsc=${health.homeTscAvailable ? 'ready' : 'unavailable'}`,
    health.pantryVersion ? `pantry=${health.pantryVersion}` : 'pantry=missing',
  ]
  return parts.join(', ')
}
