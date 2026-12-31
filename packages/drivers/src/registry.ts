/**
 * The driver registry.
 *
 * Adding a provider is one import and one entry — no orchestration, contract or
 * client change. A `driverKind` with no driver resolves to `null` rather than
 * throwing, so a session recorded against a provider this build does not ship
 * surfaces as unavailable instead of crashing the server at hydrate time.
 *
 * Every kind in the contract has a registered driver and an availability probe.
 */

import type { DriverKind } from '@harness/contract'
import type { Driver } from './types'
import { CursorDriver, GrokDriver, OpenCodeDriver } from './acp'
import { ClaudeDriver } from './claude'
import { CodexDriver } from './codex'
import { CopilotDriver } from './copilot'
import { CustomAgentDriver } from './custom-agent'
import { AntigravityDriver, FxDriver } from './extra-providers'
import { KiroDriver } from './kiro'
import { MuseDriver } from './muse'
import { probePi } from './pi-discovery'
import { PiSession } from './pi-session'

export const registry: Record<DriverKind, Driver> = {
  acp: CustomAgentDriver,
  antigravity: AntigravityDriver,
  claude: ClaudeDriver,
  codex: CodexDriver,
  copilot: CopilotDriver,
  cursor: CursorDriver,
  fx: FxDriver,
  grok: GrokDriver,
  opencode: OpenCodeDriver,
  kiro: KiroDriver,
  muse: MuseDriver,
  pi: {
    kind: 'pi',
    supportsHandoffHistory: true,
    async probe(config, options) {
      const probe = await probePi(config, options)
      // The speed picker requires the session-level service-tier bridge.
      for (const model of probe.models ?? []) {
        model.speedTiers = []
        delete model.defaultSpeedTier
      }
      return probe
    },
    create: config => Promise.resolve(new PiSession(config)),
  },
}

export function resolveDriver(kind: DriverKind): Driver | null {
  return registry[kind] ?? null
}

/** Every registered kind, for a startup probe sweep. */
export function driverKinds(): DriverKind[] {
  return Object.keys(registry) as DriverKind[]
}
