import type { Driver, DriverConfig, ProviderAgentOption, ProviderModel } from './types'
import { kiroEnvironment } from './account-environment'
import { createAcpDriver, probeKiroConfigTemplate } from './acp'
import { probeBinary, runQuiet } from './cli-driver'

// CLI arguments and configuration keys follow T3 Code's Kiro ACP v3 adapter
// at 431da7f4e55b82b386e68a9f32c543fac2efedf5. Login stays in the Kiro CLI.
const binary = 'kiro-cli'
const defaultModelId = 'default'
const compactMethod = '_kiro/session/compact'
const steerMethod = '_session/steer'
const acpArgs = ['acp', '--agent-engine=v3', '--auth-method=cli']
const agentConfigId = 'mode'
const modelListArgs = ['chat', '--list-models', '--format', 'json']

// Capability table from T3 Code at the revision above. See ../T3CODE-LICENSE.md.
const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE_4_6_EFFORT_LEVELS = ['low', 'medium', 'high', 'max']
const GPT_5_6_EFFORT_LEVELS = ['none', ...CLAUDE_EFFORT_LEVELS]
const KIMI_K3_EFFORT_LEVELS = ['low', 'high', 'max']

/**
 * Reasoning levels per Kiro model id and its default level, copied from what
 * Kiro 2.32.0 advertises, since `--list-models` names none. Unlisted models take
 * no effort; the adapter sends only a level the live session offers.
 */
const KIRO_MODEL_EFFORT: Readonly<
  Record<string, { readonly levels: ReadonlyArray<string>; readonly defaultLevel: string }>
> = {
  'claude-fable-5.1': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'high' },
  'claude-opus-5.5': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'medium' },
  'claude-opus-5': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'high' },
  'claude-opus-4.8': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'high' },
  'claude-opus-4.7': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'xhigh' },
  'claude-opus-4.6': { levels: CLAUDE_4_6_EFFORT_LEVELS, defaultLevel: 'high' },
  'claude-sonnet-5.5': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'high' },
  'claude-sonnet-5': { levels: CLAUDE_EFFORT_LEVELS, defaultLevel: 'high' },
  'claude-sonnet-4.6': { levels: CLAUDE_4_6_EFFORT_LEVELS, defaultLevel: 'high' },
  'gpt-5.6-sol': { levels: GPT_5_6_EFFORT_LEVELS, defaultLevel: 'high' },
  'gpt-5.6-terra': { levels: GPT_5_6_EFFORT_LEVELS, defaultLevel: 'high' },
  'gpt-5.6-luna': { levels: GPT_5_6_EFFORT_LEVELS, defaultLevel: 'high' },
  'kimi-k3': { levels: KIMI_K3_EFFORT_LEVELS, defaultLevel: 'max' },
}
const transport = createAcpDriver({
  kind: 'kiro',
  binary,
  acpArgs: () => acpArgs,
  sessionBehavior: {
    environment: kiroEnvironment,
    oneTimeAutoApproval: true,
    createUpdateFilter: () => {
      // Identity Center fetches its account configuration around session start.
      // Only the opening notification identifies the internal tool.
      const cloudConfigCalls = new Set<string>()
      return (params) => {
        const update = params?.update
        const metadata = update?._meta as { kiro?: { replay?: unknown, toolId?: unknown } } | undefined
        if (metadata?.kiro?.replay === true) return true
        if (!params?.sessionId || !update?.toolCallId) return false
        const type = update.sessionUpdate
        if (type !== 'tool_call' && type !== 'tool_call_update' && type !== 'tool_call_content_chunk') return false
        const key = JSON.stringify([params.sessionId, update.toolCallId])
        if (type === 'tool_call' && metadata?.kiro?.toolId === 'fetch_cloud_config')
          cloudConfigCalls.add(key)
        if (!cloudConfigCalls.has(key)) return false
        if (update.status === 'completed' || update.status === 'failed')
          cloudConfigCalls.delete(key)
        return true
      }
    },
    compaction: {
      method: compactMethod,
      advertised: (result) => {
        const extensions = result?.agentCapabilities?._meta?.kiro?.extensionMethods
        return Array.isArray(extensions) && extensions.includes(compactMethod)
      },
    },
    fork: {
      advertised: result => result?.agentCapabilities?.sessionCapabilities?.fork?._meta?.kiro?.messageId === true,
      turnId: (update) => {
        const kiro = kiroSessionInfo(update)
        return kiro?.kind === 'user_message_id_assigned' && typeof kiro.userMessageId === 'string'
          ? kiro.userMessageId : undefined
      },
      metadata: messageId => ({ kiro: { messageId } }),
    },
    steering: {
      method: steerMethod,
      // Kiro V3 retains the legacy _session method. The pinned live trace does
      // not include it in the separate list of _kiro extension methods.
      available: (result) => {
        const kiro = result?.agentCapabilities?._meta?.kiro
        return kiro?.sessionList === true
          || (Array.isArray(kiro?.extensionMethods) && kiro.extensionMethods.includes(steerMethod))
      },
      started: update => kiroSessionInfo(update)?.kind === 'turn_start'
        || ['agent_message_chunk', 'agent_thought_chunk', 'plan', 'plan_update', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate ?? ''),
      cancelAfterPromptStarts: true,
      notification: (update) => {
        const kiro = kiroSessionInfo(update)
        if (kiro?.kind === 'steering_injected' && typeof kiro.messageId === 'string')
          return { injected: kiro.messageId }
        if (kiro?.kind === 'steering_cleared' && Array.isArray(kiro.messageIds))
          return { cleared: kiro.messageIds.filter((id): id is string => typeof id === 'string') }
      },
      responseFilter: kiroSteeringNoteFilter,
    },
    configure: config => [{ configId: 'autopilot', value: config.autoApprove ? 'on' : 'off' }],
    modelConfiguration: {
      defaultModel: async (config) => {
        const executable = config.binaryPath ?? binary
        const environment = kiroEnvironment(config)
        const auth = await accountStatus(executable, config, environment)
        if (auth.status !== 'ready') return modelDefault()
        const catalog = await runQuiet(executable, modelListArgs, undefined, environment)
        return modelDefault(catalog.ok ? readJson(catalog.output) : undefined)
      },
      effortOption: 'effortLevel',
      agentOption: agentConfigId,
    },
  },
})

function kiroSessionInfo(update: { sessionUpdate?: string, _meta?: unknown }) {
  if (update.sessionUpdate !== 'session_info_update') return undefined
  const metadata = update._meta as { kiro?: { kind?: unknown, userMessageId?: unknown, messageId?: unknown, messageIds?: unknown } } | undefined
  return metadata?.kiro
}

// The Kiro CLI puts control notes in the assistant's stream after injection.
// Match their prefix across chunks without dropping a similar ordinary phrase.
function kiroSteeringNoteFilter() {
  const marker = '[STEERING steer-'
  let held = ''
  let readingNote = false
  return {
    append(text: string): string {
      let input = held + text
      held = ''
      let output = ''
      while (input) {
        if (readingNote) {
          const end = input.indexOf(']')
          if (end < 0) break
          input = input.slice(end + 1)
          readingNote = false
          continue
        }
        const start = input.indexOf(marker)
        if (start >= 0) {
          output += input.slice(0, start).trimEnd()
          input = input.slice(start + marker.length)
          readingNote = true
          continue
        }
        let suffix = Math.min(marker.length - 1, input.length)
        while (suffix > 0 && !marker.startsWith(input.slice(-suffix))) suffix--
        const split = input.length - suffix
        output += input.slice(0, split)
        held = input.slice(split)
        break
      }
      return output
    },
    finish: () => held,
  }
}

function readJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      return parsed as Record<string, unknown>
  }
  catch {
    // A CLI diagnostic is not an auth or catalog response.
  }
}

type KiroAccountStatus =
  | { status: 'ready', authentication: 'api-key' | 'native-login' }
  | { status: 'unauthenticated' | 'failed', message: string }

async function accountStatus(executable: string, config: DriverConfig, environment: NodeJS.ProcessEnv): Promise<KiroAccountStatus> {
  // T3 Code's Kiro status adapter reads only the first JSON line. Identity
  // Center writes a Profile block afterward. See T3CODE-LICENSE.md.
  const auth = await runQuiet(executable, ['whoami', '--format', 'json'], undefined, environment)
  const account = readJson(auth.output.trimStart().split('\n', 1)[0] ?? '')
  if (account?.account === null) return {
    status: 'unauthenticated',
    message: config.kiroApiKey ? 'Update the Kiro API key for this account.' : 'Run `kiro-cli login` to connect your account.',
  }
  if (!auth.ok || !account) return { status: 'failed', message: 'Could not read the Kiro CLI account.' }
  const authentication = (typeof account.accountType === 'string' ? account.accountType === 'ApiKey' : Boolean(environment.KIRO_API_KEY?.trim()))
    ? 'api-key' : 'native-login'
  if (config.kiroApiKey && authentication !== 'api-key')
    return { status: 'failed', message: 'Kiro reported a browser login for this API key account.' }
  return { status: 'ready', authentication }
}

function model(id: string, name: string, isDefault: boolean): ProviderModel {
  const effort = !isDefault && Object.hasOwn(KIRO_MODEL_EFFORT, id) ? KIRO_MODEL_EFFORT[id] : undefined
  return {
    id, name, isDefault, reasoningEfforts: effort ? [...effort.levels] : [], speedTiers: [],
    ...(effort ? { defaultReasoningEffort: effort.defaultLevel } : {}),
  }
}

function modelDefault(response?: Record<string, unknown>): string {
  return typeof response?.default_model === 'string' && response.default_model.trim() ? response.default_model : 'auto'
}

function modelCatalog(output: string): ProviderModel[] {
  const response = readJson(output)
  const defaultId = modelDefault(response)
  const listed = new Map<string, string>()
  for (const item of Array.isArray(response?.models) ? response.models : []) {
    if (typeof item?.model_id !== 'string' || !item.model_id.trim()) continue
    if (!listed.has(item.model_id)) listed.set(item.model_id, typeof item.model_name === 'string' && item.model_name.trim() ? item.model_name : item.model_id)
  }
  const models = [model(defaultModelId, listed.get(defaultId) ?? 'Kiro default', true)]
  for (const [id, name] of listed) {
    if (id !== defaultId && id !== defaultModelId) models.push(model(id, name, false))
  }
  return models
}

function agentCatalog(template: unknown): ProviderAgentOption[] | undefined {
  if (!template || typeof template !== 'object' || !('configOptions' in template) || !Array.isArray(template.configOptions)) return
  const option = template.configOptions.find(option => option?.id === agentConfigId && option.type === 'select')
  if (!Array.isArray(option?.options)) return
  const agents = new Map<string, ProviderAgentOption>()
  const add = (entries: unknown[]) => {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !('value' in entry) || typeof entry.value !== 'string') continue
      const id = entry.value.trim()
      if (!id || id.length > 200 || agents.has(id)) continue
      const label = 'name' in entry && typeof entry.name === 'string' ? entry.name.trim() : ''
      const description = 'description' in entry && typeof entry.description === 'string' ? entry.description.trim() : ''
      agents.set(id, {
        id, label: (label || id).slice(0, 200), ...(description ? { description: description.slice(0, 500) } : {}),
        ...(id === option.currentValue ? { isDefault: true } : {}),
      })
    }
  }
  for (const entry of option.options) add(Array.isArray(entry?.options) ? entry.options : [entry])
  if (agents.size) return [...agents.values()]
}

export const KiroDriver: Driver = {
  ...transport,
  async probe(config, options) {
    const executable = config.binaryPath ?? binary
    const environment = kiroEnvironment(config)
    const installed = await probeBinary(executable, undefined, environment)
    if (installed.status !== 'ready') return installed
    const key = environment.KIRO_API_KEY
    if (installed.version && key && key.length >= 8) installed.version = installed.version.replaceAll(key, '[redacted]')

    const auth = await accountStatus(executable, config, environment)
    if (auth.status !== 'ready') return { ...installed, ...auth }

    // Listing models while signed out opens a login flow. Probe only after
    // whoami succeeds and expose only the catalog, never identity details.
    if (!options?.includeModels) return { ...installed, ...auth }
    const [available, template] = await Promise.all([
      // Kiro asks its service for this list. Giving up early would replace every
      // model with "Kiro default".
      runQuiet(executable, modelListArgs, undefined, environment, 15),
      probeKiroConfigTemplate(executable, acpArgs, config).catch(() => undefined),
    ])
    const agents = agentCatalog(template)
    return { ...installed, ...auth, models: modelCatalog(available.ok ? available.output : ''), ...(agents ? { agents } : {}) }
  },
}
