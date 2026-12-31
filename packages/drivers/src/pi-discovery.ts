import type { DriverConfig, DriverProbeOptions, ProbeResult, ProviderModel } from './types'
import process from 'node:process'
import { probeBinary, providerConfigPath } from './cli-driver'
import { PiConnection, piRecord } from './pi-rpc'

const DEFAULT_MODEL: ProviderModel = {
  id: 'default',
  name: 'Pi default',
  isDefault: true,
  reasoningEfforts: [],
  speedTiers: [],
}
const PROBE_TIMEOUT_MS = 5000

export function piEnvironment(config: DriverConfig, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = config.home?.trim()
  return home ? { ...host, PI_CODING_AGENT_DIR: providerConfigPath(config.workspacePath, home) } : host
}

export function piBinary(config: DriverConfig): string {
  const binary = config.binaryPath?.trim() || 'pi'
  return /[/\\]/.test(binary) || binary === '~' ? providerConfigPath(config.workspacePath, binary) : binary
}

// Ported from packages/provider-pi/src/server/modelCapabilities.ts in T3 Code
// at 431da7f4e55b82b386e68a9f32c543fac2efedf5. See T3CODE-LICENSE.md.
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function thinkingLevels(model: Record<string, unknown>): string[] {
  if (model.reasoning !== true) return []
  const mapping = piRecord(model.thinkingLevelMap)
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = mapping?.[level]
    if (mapped === null) return false
    if (level === 'xhigh' || level === 'max') return mapped !== undefined
    return true
  })
}

function effectiveThinkingLevel(value: unknown, levels: string[]): string | undefined {
  if (typeof value !== 'string') return undefined
  const requested = PI_THINKING_LEVELS.indexOf(value)
  if (requested === -1) return undefined
  return levels.find(level => PI_THINKING_LEVELS.indexOf(level) >= requested) ?? levels.at(-1)
}

function speedTiers(value: unknown): ProviderModel['speedTiers'] {
  if (!Array.isArray(value)) return []
  const tiers = new Map([['default', { id: 'default', name: 'Standard' }]])
  for (const raw of value) {
    const tier = piRecord(raw)
    if (typeof tier?.id !== 'string' || !tier.id.trim() || tiers.has(tier.id)) continue
    const name = typeof tier.name === 'string' ? tier.name.trim() : ''
    tiers.set(tier.id, { id: tier.id, name: name || tier.id })
  }
  return tiers.size > 1 ? [...tiers.values()] : []
}

function discoverModels(inventory: unknown, state: unknown): ProviderModel[] {
  const entries = piRecord(inventory)?.models
  if (!Array.isArray(entries)) throw new Error('Pi did not return a model inventory.')
  const active = piRecord(state)
  const activeModel = piRecord(active?.model)
  const models = new Map([[DEFAULT_MODEL.id, DEFAULT_MODEL]])
  for (const entry of entries) {
    const model = piRecord(entry)
    if (typeof model?.provider !== 'string' || !model.provider.trim() || typeof model.id !== 'string' || !model.id.trim())
      throw new Error('Pi returned a model without a provider and model ID.')
    const id = `${model.provider}/${model.id}`
    if (models.has(id)) continue
    const name = typeof model.name === 'string' ? model.name.trim() : ''
    const reasoning = thinkingLevels(model)
    const defaultEffort = model.provider === activeModel?.provider && model.id === activeModel?.id
      ? effectiveThinkingLevel(active?.thinkingLevel, reasoning)
      : undefined
    const speeds = speedTiers(model.serviceTiers)
    models.set(id, {
      id,
      name: name || id,
      isDefault: false,
      reasoningEfforts: reasoning,
      ...(defaultEffort === undefined ? {} : { defaultReasoningEffort: defaultEffort }),
      speedTiers: speeds,
      ...(speeds.length ? { defaultSpeedTier: 'default' } : {}),
    })
  }
  return [...models.values()]
}

export async function probePi(config: DriverConfig, options?: DriverProbeOptions): Promise<ProbeResult> {
  const binary = piBinary(config)
  const env = piEnvironment(config)
  const installed = await probeBinary(binary, undefined, env)
  if (installed.status !== 'ready') return installed
  const version = installed.version?.match(/^(?:pi\s+)?(\d+)\.(\d+)\.(\d+)(?:[-+\s]|$)/)
  if (!version) return { ...installed, status: 'failed', message: 'Could not determine the Pi version.' }
  const [major, minor, patch] = [Number(version[1]), Number(version[2]), Number(version[3])]
  if (major === 0 && (minor < 84 || (minor === 84 && patch < 3))) {
    return { ...installed, status: 'failed', message: 'Update Pi to 0.84.3 or newer.' }
  }
  // A short-lived catalog probe must not refresh or rotate Pi's login tokens.
  const args = ['--mode', 'rpc', '--no-session', '--offline']
  const connect = (launch: string[]) => new PiConnection({ binary, args: launch, cwd: config.workspacePath, env })
  let connection = connect(args)
  try {
    let state: unknown
    try {
      state = await connection.request('get_state', {}, PROBE_TIMEOUT_MS)
    }
    catch {
      // A project trust prompt can close the subprocess before it reads stdin.
      await connection.close()
      connection = connect([...args, '--no-approve'])
      state = await connection.request('get_state', {}, PROBE_TIMEOUT_MS)
    }
    const models = discoverModels(await connection.request('get_available_models', {}, PROBE_TIMEOUT_MS), state)
    const inventory = options?.includeModels === false ? {} : { models }
    if (models.length === 1) {
      return {
        ...installed,
        ...inventory,
        status: 'unauthenticated',
        message: 'Run Pi on the Buddy host and use /login, or configure a model provider API key in Pi.',
      }
    }
    return { ...installed, ...inventory }
  }
  catch {
    return {
      ...installed,
      ...(options?.includeModels === false ? {} : { models: [DEFAULT_MODEL] }),
      message: 'Pi is installed. Model discovery could not complete and can be retried.',
    }
  }
  finally {
    await connection.close()
  }
}
