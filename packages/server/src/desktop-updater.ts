/**
 * Craft desktop/mobile updater feed resolution, channel selection, checksum
 * provenance verification, and failure-recovery state machine.
 */

import { createHash } from 'node:crypto'

export type ReleaseChannel = 'stable' | 'beta'
export type DistributionTarget = 'darwin-arm64' | 'darwin-x64' | 'linux-x64' | 'win32-x64' | 'ios-arm64' | 'android-arm64'

export interface ReleaseArtifact {
  target: DistributionTarget
  url: string
  sha256: string
  sizeBytes: number
  signatureUrl?: string
}

export interface ReleaseManifest {
  version: string
  channel: ReleaseChannel
  publishedAt: string
  minimumVersion?: string
  notesUrl: string
  artifacts: ReleaseArtifact[]
}

export type UpdateCheckResult =
  | { status: 'up-to-date', currentVersion: string }
  | { status: 'update-available', currentVersion: string, release: ReleaseManifest, artifact: ReleaseArtifact }
  | { status: 'unsupported-version', currentVersion: string, requiredMinimum: string, notesUrl: string }
  | { status: 'no-artifact', currentVersion: string, target: DistributionTarget }

export function parseSemver(version: string): [number, number, number, string] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?$/i.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  if (pa[0] !== pb[0]) return pa[0] - pb[0]
  if (pa[1] !== pb[1]) return pa[1] - pb[1]
  if (pa[2] !== pb[2]) return pa[2] - pb[2]
  if (!pa[3] && pb[3]) return 1
  if (pa[3] && !pb[3]) return -1
  return pa[3].localeCompare(pb[3])
}

/**
 * Select the newest eligible release for a channel and distribution target,
 * reporting unsupported minimum versions and missing platform assets clearly.
 */
export function selectUpdateRelease(input: {
  currentVersion: string
  channel: ReleaseChannel
  target: DistributionTarget
  releases: readonly ReleaseManifest[]
}): UpdateCheckResult {
  const eligible = input.releases
    .filter(rel => input.channel === 'beta' || rel.channel === 'stable')
    .sort((a, b) => compareSemver(b.version, a.version))

  const latest = eligible[0]
  if (!latest || compareSemver(latest.version, input.currentVersion) <= 0) {
    return { status: 'up-to-date', currentVersion: input.currentVersion }
  }
  if (latest.minimumVersion && compareSemver(input.currentVersion, latest.minimumVersion) < 0) {
    return {
      status: 'unsupported-version',
      currentVersion: input.currentVersion,
      requiredMinimum: latest.minimumVersion,
      notesUrl: latest.notesUrl,
    }
  }
  const artifact = latest.artifacts.find(item => item.target === input.target)
  if (!artifact) {
    return { status: 'no-artifact', currentVersion: input.currentVersion, target: input.target }
  }
  return { status: 'update-available', currentVersion: input.currentVersion, release: latest, artifact }
}

export function verifyArtifactChecksum(bytes: Uint8Array, expectedSha256: string): boolean {
  const clean = expectedSha256.trim().toLowerCase()
  if (!/^[\da-f]{64}$/u.test(clean)) return false
  const actual = createHash('sha256').update(bytes).digest('hex')
  return actual === clean
}

export interface CraftUpdaterBridgePayload {
  provider: 'github'
  repo: string
  channel: ReleaseChannel
  currentVersion: string
  autoDownload: boolean
  verifyChecksum: true
  maxSizeBytes: number
}

/** Build the configuration payload handed to Craft's native updater bridge. */
export function craftUpdaterBridgeConfig(options: {
  currentVersion: string
  channel?: ReleaseChannel
  autoDownload?: boolean
}): CraftUpdaterBridgePayload {
  return {
    provider: 'github',
    repo: 'stacksjs/harness',
    channel: options.channel ?? 'stable',
    currentVersion: options.currentVersion,
    autoDownload: options.autoDownload ?? false,
    verifyChecksum: true,
    // PLAN.md §11 budget: macOS DMG under 15 MB.
    maxSizeBytes: 15 * 1024 * 1024,
  }
}

export interface MachineUpdateTarget {
  id: string
  name: string
  currentVersion: string
  channel: ReleaseChannel
  target: DistributionTarget
}

export interface MultiMachineUpdateReport {
  checked: Array<{ id: string, name: string, attempts: number, result: UpdateCheckResult }>
  failed: Array<{ id: string, name: string, attempts: number, error: string }>
}

/**
 * Run update checks across multiple linked machines with bounded retries and
 * explicit per-machine failure reporting (T3 Code #64432).
 */
export async function checkMultiMachineUpdates(
  machines: readonly MachineUpdateTarget[],
  fetchReleases: (machine: MachineUpdateTarget) => Promise<readonly ReleaseManifest[]>,
  options: { maxRetries?: number, retryDelayMs?: number } = {},
): Promise<MultiMachineUpdateReport> {
  const maxRetries = Math.min(Math.max(Math.floor(options.maxRetries ?? 2), 0), 5)
  const retryDelayMs = Math.min(Math.max(Math.floor(options.retryDelayMs ?? 15), 0), 2000)
  const checked: MultiMachineUpdateReport['checked'] = []
  const failed: MultiMachineUpdateReport['failed'] = []

  for (const machine of machines) {
    let attempts = 0
    let lastError = 'Unknown error'
    let succeeded = false

    while (attempts <= maxRetries) {
      attempts += 1
      try {
        const releases = await fetchReleases(machine)
        const result = selectUpdateRelease({
          currentVersion: machine.currentVersion,
          channel: machine.channel,
          target: machine.target,
          releases,
        })
        checked.push({ id: machine.id, name: machine.name, attempts, result })
        succeeded = true
        break
      }
      catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        if (attempts <= maxRetries && retryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs))
        }
      }
    }

    if (!succeeded) {
      failed.push({ id: machine.id, name: machine.name, attempts, error: lastError })
    }
  }

  return { checked, failed }
}
