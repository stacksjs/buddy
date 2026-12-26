/**
 * Managed policy configuration and precedence resolution.
 *
 * Precedence order (highest wins):
 *   1. Managed machine policy (HARNESS_POLICY_PATH or OS managed path)
 *   2. User policy (~/.harness/policy.json)
 *   3. Built-in defaults
 *
 * Denied capabilities report their exact policy source so settings and CLI
 * operations explain why an action is unavailable.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface CustomModelRate {
  /** USD per 1M input tokens. */
  inputPerMillion: number
  /** USD per 1M output tokens. */
  outputPerMillion: number
  /** Optional USD per 1M cache-read tokens. */
  cacheReadPerMillion?: number
  /** Optional USD per 1M cache-write tokens. */
  cacheWritePerMillion?: number
}

export interface HarnessPolicyDocument {
  allowedProviders?: string[]
  blockedProviders?: string[]
  allowWorkflowWebhooks?: boolean
  allowRemoteAccess?: boolean
  allowTelemetry?: boolean
  allowVoiceDictation?: boolean
  allowExternalAgents?: boolean
  textGenerationModel?: string
  maxRetentionDays?: number
  customPricingRates?: Record<string, CustomModelRate>
}

export type PolicySource = 'managed' | 'user' | 'default'

export interface EffectiveHarnessPolicy {
  allowedProviders: string[] | null
  blockedProviders: string[]
  allowWorkflowWebhooks: boolean
  allowRemoteAccess: boolean
  allowTelemetry: boolean
  allowVoiceDictation: boolean
  allowExternalAgents: boolean
  textGenerationModel: string | null
  maxRetentionDays: number | null
  customPricingRates: Record<string, CustomModelRate>
  sources: Record<keyof HarnessPolicyDocument, PolicySource>
  filesLoaded: { source: 'managed' | 'user', path: string }[]
}

export interface PolicyDecision {
  allowed: boolean
  source: PolicySource
  reason?: string
}

const DEFAULTS: Omit<EffectiveHarnessPolicy, 'sources' | 'filesLoaded'> = {
  allowedProviders: null,
  blockedProviders: [],
  allowWorkflowWebhooks: true,
  allowRemoteAccess: true,
  allowTelemetry: false,
  allowVoiceDictation: true,
  allowExternalAgents: true,
  textGenerationModel: null,
  maxRetentionDays: null,
  customPricingRates: {},
}

export function defaultManagedPolicyPath(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') return '/Library/Application Support/Harness/policy.json'
  if (platform === 'win32') return join(process.env.PROGRAMDATA ?? 'C:\\ProgramData', 'Harness', 'policy.json')
  return '/etc/harness/policy.json'
}

export function defaultUserPolicyPath(home = homedir()): string {
  return join(home, '.harness', 'policy.json')
}

function readPolicyFile(path: string): HarnessPolicyDocument | null {
  if (!path || !existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as HarnessPolicyDocument
  }
  catch {
    return null
  }
}

function sanitizeStringArray(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined
  const out = input
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean)
  return [...new Set(out)]
}

function sanitizeRates(input: unknown): Record<string, CustomModelRate> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const out: Record<string, CustomModelRate> = {}
  for (const [model, raw] of Object.entries(input as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const rate = raw as Partial<CustomModelRate>
    if (typeof rate.inputPerMillion !== 'number' || !Number.isFinite(rate.inputPerMillion) || rate.inputPerMillion < 0) continue
    if (typeof rate.outputPerMillion !== 'number' || !Number.isFinite(rate.outputPerMillion) || rate.outputPerMillion < 0) continue
    out[model.trim()] = {
      inputPerMillion: rate.inputPerMillion,
      outputPerMillion: rate.outputPerMillion,
      ...(typeof rate.cacheReadPerMillion === 'number' && rate.cacheReadPerMillion >= 0 ? { cacheReadPerMillion: rate.cacheReadPerMillion } : {}),
      ...(typeof rate.cacheWritePerMillion === 'number' && rate.cacheWritePerMillion >= 0 ? { cacheWritePerMillion: rate.cacheWritePerMillion } : {}),
    }
  }
  return out
}

export function mergePolicies(
  userDoc: HarnessPolicyDocument | null,
  managedDoc: HarnessPolicyDocument | null,
  filesLoaded: { source: 'managed' | 'user', path: string }[] = [],
): EffectiveHarnessPolicy {
  const effective: EffectiveHarnessPolicy = {
    ...DEFAULTS,
    blockedProviders: [],
    customPricingRates: {},
    sources: {
      allowedProviders: 'default',
      blockedProviders: 'default',
      allowWorkflowWebhooks: 'default',
      allowRemoteAccess: 'default',
      allowTelemetry: 'default',
      allowVoiceDictation: 'default',
      allowExternalAgents: 'default',
      textGenerationModel: 'default',
      maxRetentionDays: 'default',
      customPricingRates: 'default',
    },
    filesLoaded,
  }

  const apply = (doc: HarnessPolicyDocument | null, source: 'user' | 'managed') => {
    if (!doc) return
    const allowed = sanitizeStringArray(doc.allowedProviders)
    if (allowed !== undefined) {
      effective.allowedProviders = allowed
      effective.sources.allowedProviders = source
    }
    const blocked = sanitizeStringArray(doc.blockedProviders)
    if (blocked !== undefined) {
      effective.blockedProviders = source === 'managed'
        ? [...new Set([...effective.blockedProviders, ...blocked])]
        : blocked
      effective.sources.blockedProviders = source
    }
    const booleans: (keyof Pick<HarnessPolicyDocument, 'allowWorkflowWebhooks' | 'allowRemoteAccess' | 'allowTelemetry' | 'allowVoiceDictation' | 'allowExternalAgents'>)[] = [
      'allowWorkflowWebhooks',
      'allowRemoteAccess',
      'allowTelemetry',
      'allowVoiceDictation',
      'allowExternalAgents',
    ]
    for (const key of booleans) {
      if (typeof doc[key] === 'boolean') {
        effective[key] = doc[key]
        effective.sources[key] = source
      }
    }
    if (typeof doc.textGenerationModel === 'string' && doc.textGenerationModel.trim()) {
      effective.textGenerationModel = doc.textGenerationModel.trim().slice(0, 200)
      effective.sources.textGenerationModel = source
    }
    if (typeof doc.maxRetentionDays === 'number' && Number.isSafeInteger(doc.maxRetentionDays) && doc.maxRetentionDays >= 1) {
      effective.maxRetentionDays = doc.maxRetentionDays
      effective.sources.maxRetentionDays = source
    }
    const rates = sanitizeRates(doc.customPricingRates)
    if (rates) {
      effective.customPricingRates = { ...effective.customPricingRates, ...rates }
      effective.sources.customPricingRates = source
    }
  }

  apply(userDoc, 'user')
  apply(managedDoc, 'managed')
  return effective
}

export function loadEffectivePolicy(options: {
  managedPath?: string
  userPath?: string
  env?: Record<string, string | undefined>
} = {}): EffectiveHarnessPolicy {
  const env = options.env ?? process.env
  const managedPath = options.managedPath ?? env.HARNESS_POLICY_PATH ?? defaultManagedPolicyPath()
  const userPath = options.userPath ?? defaultUserPolicyPath()
  const filesLoaded: { source: 'managed' | 'user', path: string }[] = []
  const userDoc = readPolicyFile(userPath)
  if (userDoc) filesLoaded.push({ source: 'user', path: userPath })
  const managedDoc = readPolicyFile(managedPath)
  if (managedDoc) filesLoaded.push({ source: 'managed', path: managedPath })
  return mergePolicies(userDoc, managedDoc, filesLoaded)
}

export function checkProviderPolicy(policy: EffectiveHarnessPolicy, driverKind: string): PolicyDecision {
  const kind = driverKind.trim().toLowerCase()
  if (policy.blockedProviders.includes(kind)) {
    return {
      allowed: false,
      source: policy.sources.blockedProviders,
      reason: `Provider "${kind}" is blocked by ${policy.sources.blockedProviders} policy.`,
    }
  }
  if (policy.allowedProviders !== null && !policy.allowedProviders.includes(kind)) {
    return {
      allowed: false,
      source: policy.sources.allowedProviders,
      reason: `Provider "${kind}" is not in the ${policy.sources.allowedProviders} policy allowlist.`,
    }
  }
  return { allowed: true, source: 'default' }
}

export function checkFeaturePolicy(
  policy: EffectiveHarnessPolicy,
  feature: 'allowWorkflowWebhooks' | 'allowRemoteAccess' | 'allowTelemetry' | 'allowVoiceDictation' | 'allowExternalAgents',
): PolicyDecision {
  if (!policy[feature]) {
    const source = policy.sources[feature]
    return {
      allowed: false,
      source,
      reason: `Feature "${feature}" is disabled by ${source} policy.`,
    }
  }
  return { allowed: true, source: policy.sources[feature] }
}
