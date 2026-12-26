/**
 * Custom ACP agent registry.
 *
 * Allows users and organizations to register arbitrary ACP-speaking binaries
 * alongside the built-in drivers. Registered agents reuse Harness's shared ACP
 * client, probing, and conformance contract.
 */

import type { DriverKind } from '@harness/contract'
import type { Driver, DriverConfig } from './types'
import { createAcpDriver } from './acp'

export interface CustomAcpAgentEntry {
  id: string
  name: string
  binary: string
  args: string[]
  modelFlag?: string
  authProbeArgs?: string[]
  loggedOutPattern?: string
  loginHint?: string
}

const VALID_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/u

export function validateCustomAcpAgent(input: Partial<CustomAcpAgentEntry>): CustomAcpAgentEntry {
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : ''
  if (!VALID_ID.test(id))
    throw new Error('Custom ACP agent id must be 1 to 48 lowercase letters, digits, hyphens, or underscores.')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name || name.length > 80 || /\p{Cc}/u.test(name))
    throw new Error('Custom ACP agent name must be 1 to 80 printable characters.')
  const binary = typeof input.binary === 'string' ? input.binary.trim() : ''
  if (!binary || binary.length > 260 || /[\p{Cc}\0]/u.test(binary))
    throw new Error('Custom ACP agent binary must be a non-empty executable path or name.')
  const args = Array.isArray(input.args)
    ? input.args.filter((arg): arg is string => typeof arg === 'string' && !/[\0\r\n]/.test(arg))
    : ['acp']
  const modelFlag = typeof input.modelFlag === 'string' && /^--?[a-z0-9-]+$/i.test(input.modelFlag.trim())
    ? input.modelFlag.trim()
    : undefined
  const authProbeArgs = Array.isArray(input.authProbeArgs)
    ? input.authProbeArgs.filter((arg): arg is string => typeof arg === 'string' && !/[\0\r\n]/.test(arg))
    : undefined
  const loggedOutPattern = typeof input.loggedOutPattern === 'string' && input.loggedOutPattern.trim()
    ? input.loggedOutPattern.trim().slice(0, 200)
    : undefined
  const loginHint = typeof input.loginHint === 'string' && input.loginHint.trim()
    ? input.loginHint.trim().slice(0, 200)
    : undefined

  return {
    id,
    name,
    binary,
    args: args.length ? args : ['acp'],
    ...(modelFlag ? { modelFlag } : {}),
    ...(authProbeArgs?.length ? { authProbeArgs } : {}),
    ...(loggedOutPattern ? { loggedOutPattern } : {}),
    ...(loginHint ? { loginHint } : {}),
  }
}

export function driverFromCustomAcpEntry(entry: CustomAcpAgentEntry): Driver {
  const pattern = entry.loggedOutPattern ? new RegExp(entry.loggedOutPattern, 'i') : undefined
  return createAcpDriver({
    kind: entry.id as DriverKind,
    binary: entry.binary,
    acpArgs: (config: DriverConfig) => {
      if (entry.modelFlag && config.model && config.model !== 'default') {
        return [...entry.args, entry.modelFlag, config.model]
      }
      return [...entry.args]
    },
    ...(entry.authProbeArgs && pattern
      ? {
          auth: {
            probeArgs: entry.authProbeArgs,
            loggedOutPattern: pattern,
            loginHint: entry.loginHint ?? `authenticate ${entry.name}`,
          },
        }
      : {}),
  })
}

export class AcpAgentRegistry {
  private readonly entries = new Map<string, CustomAcpAgentEntry>()

  register(input: Partial<CustomAcpAgentEntry>): CustomAcpAgentEntry {
    const entry = validateCustomAcpAgent(input)
    this.entries.set(entry.id, entry)
    return entry
  }

  remove(id: string): boolean {
    return this.entries.delete(id.trim().toLowerCase())
  }

  list(): CustomAcpAgentEntry[] {
    return [...this.entries.values()].sort((a, b) => a.id.localeCompare(b.id))
  }

  get(id: string): CustomAcpAgentEntry | undefined {
    return this.entries.get(id.trim().toLowerCase())
  }

  resolveDriver(id: string): Driver | null {
    const entry = this.get(id)
    return entry ? driverFromCustomAcpEntry(entry) : null
  }

  toJSON(): CustomAcpAgentEntry[] {
    return this.list()
  }

  static fromJSON(raw: unknown): AcpAgentRegistry {
    const registry = new AcpAgentRegistry()
    if (!Array.isArray(raw)) return registry
    for (const item of raw) {
      if (item && typeof item === 'object') {
        try { registry.register(item as Partial<CustomAcpAgentEntry>) }
        catch {}
      }
    }
    return registry
  }
}
