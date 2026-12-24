import type { VulnerableDependency } from '../types'
import { basename } from 'node:path'
import { compareNumeric } from '../ecosystems/shared'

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
 * @returns The overrides, and what needs its parent upgraded instead
 */
export function planSecurityOverrides(
  vulnerabilities: readonly VulnerableDependency[],
  manager?: OverrideManager,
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
    const planned = overrides.get(key)
    if (!planned || compareNumeric(recommendedVersion!, planned.recommendedVersion) > 0)
      overrides.set(key, { packageName: name, key, range: `^${recommendedVersion}`, previousVersion: currentVersion, recommendedVersion: recommendedVersion! })
  }

  return { overrides: [...overrides.values()], skipped }
}
