import type { SuggestedOverride, VulnerabilityAuditReport, VulnerableDependency } from '../types'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { compareNumeric } from '../ecosystems/shared'
import { isPlainObject } from '../utils/guards'
import { advisoryVersion } from './security-advisories'

/** Package managers with overrides, which differ in what one can be limited to. */
export type OverrideManager = 'bun' | 'npm' | 'pnpm' | 'yarn'

/** An override that moves a transitive dependency to its fixed version. */
export interface SecurityOverride {
  packageName: string
  /** Key in `overrides` or `resolutions`: the name, or `name@3` for one major */
  key: string
  range: string
  previousVersion: string
  recommendedVersion: string
}

/** A vulnerable package no override can fix safely. */
export interface SkippedOverride {
  packageName: string
  version: string
  reason: string
}

const MANAGER_BY_LOCKFILE: Record<string, OverrideManager> = {
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
}

/** The part of a version that a caret range holds on to: `3`, `0.4` or `0.0.7`. */
export function compatibleLine(version: string): string {
  const [major = '0', minor = '0', patch = '0'] = version.replace(/^v/i, '').split(/[-+]/)[0]!.split('.')
  if (major !== '0')
    return major
  return minor !== '0' ? `0.${minor}` : `0.0.${patch}`
}

/**
 * Work out the overrides that fix transitive npm vulnerabilities.
 *
 * An override replaces the version for every dependent. One that crosses a
 * major hands code written for 3.x a 5.x, so a fix is only offered within the
 * release line that is installed, and limited to it where others are too.
 *
 * @param vulnerabilities - Findings of an audit
 * @param manager - Package manager to write for (default: whichever wrote the lock file)
 * @param directNames - What the project depends on itself, which npm refuses to override
 * @returns The overrides, and what needs its parent upgraded instead
 */
export function planSecurityOverrides(
  vulnerabilities: readonly VulnerableDependency[],
  manager?: OverrideManager,
  directNames: ReadonlySet<string> = new Set(),
): { overrides: SecurityOverride[], skipped: SkippedOverride[] } {
  const overrides = new Map<string, SecurityOverride>()
  const skipped: SkippedOverride[] = []
  const linesByName = new Map<string, Set<string>>()
  const affected = vulnerabilities.filter(item => item.ecosystem === 'npm' && item.isTransitive && item.recommendedVersion)

  for (const { name, currentVersion, installedVersions = [] } of affected) {
    const lines = linesByName.get(name) ?? new Set()
    for (const version of [currentVersion, ...installedVersions])
      lines.add(compatibleLine(version))
    linesByName.set(name, lines)
  }

  for (const { name, currentVersion, recommendedVersion, file, dependencyPath } of affected) {
    const line = compatibleLine(currentVersion)
    const skip = (reason: string): unknown => skipped.push({ packageName: name, version: currentVersion, reason })
    const parent = dependencyPath && dependencyPath.length > 1 ? dependencyPath[0]! : 'the package that depends on it'
    if (compatibleLine(recommendedVersion!) !== line) {
      skip(`it is fixed in ${recommendedVersion}, a breaking release; upgrade ${parent}`)
      continue
    }

    const isOnlyLine = linesByName.get(name)!.size === 1
    const writer = manager ?? MANAGER_BY_LOCKFILE[basename(file)] ?? 'npm'
    if (!isOnlyLine && (writer === 'bun' || writer === 'yarn')) {
      skip(`${[...linesByName.get(name)!].sort(compareNumeric).map(other => `${other}.x`).join(' and ')} are installed, and an override would replace them all; upgrade ${parent}`)
      continue
    }

    const key = isOnlyLine ? name : `${name}@${line}`
    if (writer === 'npm' && key === name && directNames.has(name)) {
      skip('it is a direct dependency too; upgrade that')
      continue
    }

    const planned = overrides.get(key)
    if (!planned || compareNumeric(recommendedVersion!, planned.recommendedVersion) > 0)
      overrides.set(key, { packageName: name, key, range: `^${recommendedVersion}`, previousVersion: currentVersion, recommendedVersion: recommendedVersion! })
  }

  return { overrides: [...overrides.values()], skipped }
}

/** Lock files by precedence, for a project that has more than one. */
const LOCKFILES = ['bun.lock', 'bun.lockb', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'] as const

/**
 * The package manager a project is installed with.
 *
 * @param directory - Root of the project
 * @returns The manager, or undefined without a lock file
 */
export function overrideManagerOf(directory: string): OverrideManager | undefined {
  const lockfile = LOCKFILES.find(name => existsSync(join(directory, name)))
  return lockfile && MANAGER_BY_LOCKFILE[lockfile]
}

function readText(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf-8') : undefined
}

function readManifest(directory: string): Record<string, unknown> | null {
  try {
    const manifest: unknown = JSON.parse(readText(join(directory, 'package.json')) ?? 'null')
    return isPlainObject(manifest) ? manifest : null
  }
  catch {
    return null
  }
}

/** Workspace settings, null when there are none or they do not parse. */
function readWorkspaceSettings(directory: string): Record<string, unknown> | null {
  try {
    const settings: unknown = Bun.YAML.parse(readText(join(directory, 'pnpm-workspace.yaml')) ?? '')
    return isPlainObject(settings) ? settings : null
  }
  catch {
    return null
  }
}

/**
 * Where a package manager reads overrides from.
 *
 * pnpm took them from `package.json` up to version 10, and has only read
 * `pnpm-workspace.yaml` since 11, ignoring the other.
 *
 * @param directory - Root of the project
 * @param manager - What it is installed with
 */
export function overrideLocation(directory: string, manager: OverrideManager): Pick<SuggestedOverride, 'file' | 'field'> {
  if (manager !== 'pnpm')
    return { file: 'package.json', field: manager === 'yarn' ? 'resolutions' : 'overrides' }

  const manifest = readManifest(directory)
  const settings = readWorkspaceSettings(directory)
  const [, version] = /^pnpm@(\d+)/.exec(String(manifest?.packageManager ?? '')) ?? []
  const isInManifest = version && Number(version) !== 10
    ? Number(version) < 10
    // Version 10 reads both, and so may an unknown one: stay with what is used.
    : !settings?.overrides && isPlainObject(manifest?.pnpm)
  return isInManifest ? { file: 'package.json', field: 'pnpm.overrides' } : { file: 'pnpm-workspace.yaml', field: 'overrides' }
}

/** What an override needs to be, or why it stays as it is. */
function mergeOverride(current: unknown, { range, recommendedVersion }: SecurityOverride): { range?: string, reason?: string } {
  if (current === undefined)
    return { range }
  if (typeof current !== 'string')
    return { reason: 'package.json already has nested overrides for it' }
  const floor = advisoryVersion(current)
  if (!floor)
    return { reason: `it is already overridden with \`${current}\`` }
  // Never downgrade an existing override whose floor is already high enough.
  return compareNumeric(floor, recommendedVersion) >= 0 ? {} : { range }
}

/** Set entries under `overrides` in `pnpm-workspace.yaml`, leaving the rest of it as written. */
export function writeWorkspaceOverrides(content: string, entries: Record<string, string>): string {
  const quote = (text: string): string => `'${text.replaceAll('\'', '\'\'')}'`
  const render = (indent: string, [key, range]: [string, string]): string => `${indent}${quote(key)}: ${quote(range)}`
  const lines = content.split('\n')
  const start = lines.findIndex(line => /^overrides\s*:/.test(line))

  if (start === -1) {
    const before = content.trim() ? `${content.trimEnd()}\n\n` : ''
    return `${before}overrides:\n${Object.entries(entries).map(entry => render('  ', entry)).join('\n')}\n`
  }

  // `overrides: { a: 1.0.0 }` has no lines of its own to add to.
  if (/^overrides\s*:\s*\{/.test(lines[start]!)) {
    const { overrides } = Bun.YAML.parse(content) as { overrides: Record<string, unknown> }
    const merged = { ...overrides, ...entries }
    lines.splice(start, 1, 'overrides:', ...Object.entries(merged).map(([key, range]) => render('  ', [key, String(range)])))
    return lines.join('\n')
  }

  const next = lines.findIndex((line, index) => index > start && /^[^\s#]/.test(line))
  let end = next === -1 ? lines.length : next
  while (end > start + 1 && !/^\s+\S/.test(lines[end - 1]!))
    end--

  const indent = /^\s+/.exec(lines.slice(start + 1, end).find(line => /^\s+[^\s#]/.test(line)) ?? '')?.[0] ?? '  '
  const keyOf = (line: string): string | undefined => {
    const [, single, double, plain] = /^\s+(?:'([^']*)'|"([^"]*)"|([^\s'"#][^:]*?))\s*:(?:\s|$)/.exec(line) ?? []
    return single ?? double ?? plain
  }
  const added = Object.entries(entries).filter(([key, range]) => {
    const index = lines.findIndex((line, at) => at > start && at < end && keyOf(line) === key)
    if (index === -1)
      return true
    const comment = /\s#.*$/.exec(lines[index]!)?.[0] ?? ''
    lines[index] = `${render(indent, [key, range])}${comment}`
    return false
  })
  lines.splice(end, 0, ...added.map(entry => render(indent, entry)))
  return lines.join('\n')
}

export interface AppliedSecurityOverride {
  packageName: string
  previousVersion: string
  overrideRange: string
  file: string
}

/**
 * Apply minimal override/resolution entries to a project for the fixable
 * transitive npm vulnerabilities of an audit, where its package manager reads
 * them. An existing stricter override stays as it is.
 *
 * @param rootDir - Project to edit
 * @param report - Findings to fix
 * @param onSkip - Told about each vulnerability an override would not fix safely
 * @returns What was written
 */
export function applyTransitiveSecurityOverrides(
  rootDir: string,
  report: VulnerabilityAuditReport,
  onSkip: (skipped: SkippedOverride) => void = () => {},
): AppliedSecurityOverride[] {
  const manifest = readManifest(rootDir)
  if (!manifest)
    return []

  // A nested project has a package.json of its own to override in.
  const vulnerabilities = report.vulnerabilities.filter(({ file }) => dirname(file.replaceAll('\\', '/')) === '.')
  const manager = overrideManagerOf(rootDir)
  const { overrides, skipped } = planSecurityOverrides(vulnerabilities, manager, directDependencies(manifest))
  skipped.forEach(onSkip)

  const writer = manager ?? (vulnerabilities.some(({ file }) => file === 'yarn.lock') ? 'yarn' : 'npm')
  const { file, field } = overrideLocation(rootDir, writer)
  const [section, parent] = field.split('.').reverse() as [string, string?]
  const settings = file === 'package.json' ? manifest : readWorkspaceSettings(rootDir) ?? {}
  const objectIn = (value: unknown): Record<string, unknown> => isPlainObject(value) ? value : {}
  const owner = parent ? objectIn(settings[parent]) : settings
  const existing = objectIn(owner[section])

  const entries: Record<string, string> = {}
  const applied: AppliedSecurityOverride[] = []
  for (const override of overrides) {
    const { packageName, previousVersion, key } = override
    const { range, reason } = mergeOverride(existing[key], override)
    if (reason)
      onSkip({ packageName, version: previousVersion, reason })
    if (!range)
      continue
    entries[key] = range
    applied.push({ packageName, previousVersion, overrideRange: range, file })
  }
  if (applied.length === 0)
    return []

  const path = join(rootDir, file)
  const raw = readText(path) ?? ''
  if (file !== 'package.json') {
    writeFileSync(path, writeWorkspaceOverrides(raw, entries), 'utf-8')
    return applied
  }

  const merged = { [section]: { ...existing, ...entries } }
  const updated = { ...manifest, ...(parent ? { [parent]: { ...owner, ...merged } } : merged) }
  const indent = /^([ \t]+)"/m.exec(raw)?.[1] ?? 2
  writeFileSync(path, `${JSON.stringify(updated, null, indent)}${raw.endsWith('\n') ? '\n' : ''}`, 'utf-8')
  return applied
}

/** Names a manifest installs itself, whichever way. */
function directDependencies(manifest: Record<string, unknown>): Set<string> {
  return new Set(['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(section => Object.keys(manifest[section] ?? {})))
}

/**
 * Say which override fixes each vulnerability of a project, or why none does.
 *
 * @param directory - Root of the project
 * @param vulnerabilities - Its findings
 * @returns The override or the reason, by finding
 */
export function suggestOverrides(
  directory: string,
  vulnerabilities: readonly VulnerableDependency[],
): Map<VulnerableDependency, { override?: SuggestedOverride, reason?: string }> {
  const manager = overrideManagerOf(directory) ?? 'npm'
  const { overrides, skipped } = planSecurityOverrides(vulnerabilities, manager, directDependencies(readManifest(directory) ?? {}))
  const location = overrideLocation(directory, manager)

  return new Map(vulnerabilities.map((vulnerability) => {
    const { name, currentVersion } = vulnerability
    const planned = overrides.find(({ key }) => key === name || key === `${name}@${compatibleLine(currentVersion)}`)
    const reason = skipped.find(({ packageName, version }) => packageName === name && version === currentVersion)?.reason
    return [vulnerability, planned && !reason ? { override: { key: planned.key, range: planned.range, ...location } } : { reason }]
  }))
}
