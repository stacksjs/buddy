/**
 * Managed policy configuration and precedence resolution.
 *
 * Precedence order (highest wins):
 *   1. Managed machine policy, at a path only an administrator can write.
 *      HARNESS_POLICY_PATH names one where that file does not exist. It cannot
 *      replace it, or anyone could step around the policy with a variable.
 *   2. User policy (~/.harness/policy.json)
 *   3. Built-in defaults
 *
 * A policy that cannot be read is an error, not an absent policy. Carrying on
 * with the defaults would quietly allow whatever the file was there to stop.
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

export function defaultManagedPolicyPath(platform: NodeJS.Platform = process.platform, exists = existsSync): string {
  const at = (name: string) => platform === 'darwin'
    ? `/Library/Application Support/${name}/policy.json`
    : platform === 'win32'
      ? join(process.env.PROGRAMDATA ?? 'C:\\ProgramData', name, 'policy.json')
      : `/etc/${name.toLowerCase()}/policy.json`
  // Buddy was called Harness. A policy an administrator wrote then still applies.
  return exists(at('Buddy')) || !exists(at('Harness')) ? at('Buddy') : at('Harness')
}

export function defaultUserPolicyPath(home = homedir()): string {
  return join(home, '.harness', 'policy.json')
}

export class PolicyFileError extends Error {
  constructor(readonly path: string, problem: string) {
    super(`Buddy cannot apply the policy in ${path}: ${problem} Correct the file, or remove it to use the defaults.`)
    this.name = 'PolicyFileError'
  }
}

const isStrings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string')
const isBoolean = (value: unknown) => typeof value === 'boolean'
const fieldChecks: Record<keyof HarnessPolicyDocument, [(value: unknown) => boolean, string]> = {
  allowedProviders: [isStrings, 'a list of provider names'],
  blockedProviders: [isStrings, 'a list of provider names'],
  allowWorkflowWebhooks: [isBoolean, 'true or false'],
  allowRemoteAccess: [isBoolean, 'true or false'],
  allowTelemetry: [isBoolean, 'true or false'],
  allowVoiceDictation: [isBoolean, 'true or false'],
  allowExternalAgents: [isBoolean, 'true or false'],
  textGenerationModel: [value => typeof value === 'string', 'a model name'],
  maxRetentionDays: [value => Number.isSafeInteger(value) && (value as number) >= 1, 'a whole number of days'],
  customPricingRates: [value => typeof value === 'object' && value !== null && !Array.isArray(value), 'an object of model rates'],
}

function readPolicyFile(path: string): HarnessPolicyDocument | null {
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new PolicyFileError(path, 'the file could not be opened.')
  }
  let parsed: unknown
  try { parsed = JSON.parse(text) }
  catch { throw new PolicyFileError(path, 'it is not valid JSON.') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new PolicyFileError(path, 'it must contain a JSON object.')
  for (const [field, [valid, expected]] of Object.entries(fieldChecks)) {
    const value = (parsed as Record<string, unknown>)[field]
    if (value !== undefined && !valid(value)) throw new PolicyFileError(path, `"${field}" must be ${expected}.`)
  }
  return parsed as HarnessPolicyDocument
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
      // A managed list replaces the default, but does not hand back what the user turned off.
      effective.allowedProviders = effective.allowedProviders?.filter(kind => allowed.includes(kind)) ?? allowed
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
  const machinePath = options.managedPath ?? defaultManagedPolicyPath()
  const managedPath = existsSync(machinePath) ? machinePath : env.HARNESS_POLICY_PATH ?? machinePath
  const userPath = options.userPath ?? defaultUserPolicyPath()
  const filesLoaded: { source: 'managed' | 'user', path: string }[] = []
  const userDoc = readPolicyFile(userPath)
  if (userDoc) filesLoaded.push({ source: 'user', path: userPath })
  const managedDoc = readPolicyFile(managedPath)
  if (managedDoc) filesLoaded.push({ source: 'managed', path: managedPath })
  return mergePolicies(userDoc, managedDoc, filesLoaded)
}

const refusal = (source: PolicySource, what: string) =>
  `${source === 'managed' ? 'The policy managed on this machine' : 'Your Buddy policy file'} does not allow ${what}.`

const featureNames = {
  allowWorkflowWebhooks: 'workflow webhooks',
  allowRemoteAccess: 'remote access',
  allowTelemetry: 'telemetry',
  allowVoiceDictation: 'voice dictation',
  allowExternalAgents: 'external agents',
}

export function checkProviderPolicy(policy: EffectiveHarnessPolicy, driverKind: string): PolicyDecision {
  const kind = driverKind.trim().toLowerCase()
  if (policy.blockedProviders.includes(kind)) {
    return {
      allowed: false,
      source: policy.sources.blockedProviders,
      reason: refusal(policy.sources.blockedProviders, kind),
    }
  }
  if (policy.allowedProviders !== null && !policy.allowedProviders.includes(kind)) {
    return {
      allowed: false,
      source: policy.sources.allowedProviders,
      reason: refusal(policy.sources.allowedProviders, kind),
    }
  }
  return { allowed: true, source: 'default' }
}

export function checkFeaturePolicy(
  policy: EffectiveHarnessPolicy,
  feature: keyof typeof featureNames,
): PolicyDecision {
  if (!policy[feature]) {
    const source = policy.sources[feature]
    return {
      allowed: false,
      source,
      reason: refusal(source, featureNames[feature]),
    }
  }
  return { allowed: true, source: policy.sources[feature] }
}
