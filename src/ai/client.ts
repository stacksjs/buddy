import type { BuddyConfig } from '../types'
import type { Logger } from '../utils/logger'
import type { AiClient, AiCompletionRequest, AiProvider, AiProviderName, AiResponse } from './types'
import process from 'node:process'
import { getDefaultLogger } from '../utils/logger'
import { MODEL_ALIASES, PROVIDER_DEFAULT_MODEL, PROVIDER_KEY_ENV, PROVIDER_PRIORITY, providerOfModel, resolveModelAlias } from './aliases'
import { createAnthropicProvider } from './providers/anthropic'
import { createGoogleProvider } from './providers/google'
import { createOpenAiProvider } from './providers/openai'
import { redactError } from './redact'
import { AiBudgetExceededError, AiProviderError } from './types'
import { recordAiUsage } from './usage'

/** What provider, model and credentials a run resolved to. */
export interface AiResolution {
  provider: AiProviderName
  model: string
  apiKey: string
  baseUrl?: string
  /** Environment variable the key came from, for diagnostics */
  apiKeyEnv?: string
}

/**
 * Work out which provider and model to use, and find its key.
 *
 * Resolution order is explicit config, then the vendor of the configured model,
 * then the first provider in priority order with a key present. A key of its
 * own or an endpoint of its own belongs to one provider, so with either of them
 * nothing is guessed: a key must never reach somebody it was not meant for. Returning `null` rather than throwing is
 * deliberate: no key configured is the normal state for a dependency bot, and
 * every AI feature is expected to degrade to a no-op rather than fail the run.
 *
 * @param config - Full buddy configuration
 * @param env - Environment to read keys from (defaults to `process.env`)
 * @returns The resolution, or `null` when no provider is usable
 */
export function resolveAiProvider(
  config: BuddyConfig,
  env: Record<string, string | undefined> = process.env,
): AiResolution | null {
  const ai = config.ai
  if (ai?.enabled === false)
    return null

  const named = env.BUDDY_MODEL || ai?.model
  const known = ai?.provider ?? (named ? providerOfModel(named) : undefined)
  const candidates = known ? [known] : PROVIDER_PRIORITY.filter(provider => findApiKey(provider, ai, env))
  if (!known && (ai?.apiKeyEnv || (ai?.baseUrl && candidates.length > 1)))
    return null

  for (const provider of candidates) {
    const found = findApiKey(provider, ai, env)
    if (!found)
      continue

    const { key: apiKey, source: apiKeyEnv } = found

    const model = resolveModel(provider, named)
    if (!model)
      continue

    return {
      provider,
      model,
      apiKey,
      apiKeyEnv,
      ...(ai?.baseUrl ? { baseUrl: ai.baseUrl } : {}),
    }
  }

  return null
}

/**
 * Build an AI client from configuration.
 *
 * @param config - Full buddy configuration
 * @param logger - Logger for diagnostics; defaults to the process-wide logger
 * @returns A client, or `null` when no provider is configured — callers must
 * treat `null` as "AI features are off" rather than as an error
 * @example
 * ```ts
 * const ai = createAiClient(config)
 * if (!ai) {
 *   logger.info('AI disabled (no API key)')
 *   return
 * }
 * const response = await ai.complete({ messages: [{ role: 'user', content: 'hi' }] })
 * ```
 */
export function createAiClient(config: BuddyConfig, logger: Logger = getDefaultLogger()): AiClient | null {
  const resolution = resolveAiProvider(config)
  if (!resolution) {
    logger.debug('AI disabled: no provider configured with an available API key')
    return null
  }

  const provider = instantiate(resolution)
  const budget = config.ai?.maxTokensPerRun
  const inputBudget = config.ai?.maxInputTokensPerRun
  const defaultEffort = config.ai?.effort

  let tokensUsed = 0
  let inputTokensUsed = 0

  return {
    provider: resolution.provider,
    model: resolution.model,

    get tokensUsed() {
      return tokensUsed
    },

    async complete(request: AiCompletionRequest): Promise<AiResponse> {
      // Checked before the call rather than after, so an exhausted budget
      // cannot spend one more request's worth of tokens on its way out.
      if (budget !== undefined && tokensUsed >= budget)
        throw new AiBudgetExceededError(tokensUsed, budget)
      if (inputBudget !== undefined && inputTokensUsed >= inputBudget)
        throw new AiBudgetExceededError(inputTokensUsed, inputBudget, 'input')

      const model = (request.model ? resolveModel(resolution.provider, request.model) : undefined) ?? resolution.model

      try {
        const response = await provider.complete(
          { ...request, effort: request.effort ?? defaultEffort },
          model,
        )

        tokensUsed += response.usage.outputTokens
        inputTokensUsed += response.usage.inputTokens - (response.usage.cachedInputTokens ?? 0)
        recordAiUsage(response.usage)
        logger.debug(
          `AI ${resolution.provider}/${response.model}: `
          + `${response.usage.inputTokens} in, ${response.usage.outputTokens} out (${response.stopReason})`,
        )

        return response
      }
      catch (error) {
        if (error instanceof AiBudgetExceededError)
          throw error

        // Provider errors often echo request headers back, which carry the key.
        const message = redactError(error)
        logger.warn(`⚠️ AI request failed (${resolution.provider}): ${message}`)
        throw error instanceof AiProviderError
          ? new AiProviderError(message, error.provider, error.status)
          : new AiProviderError(message, resolution.provider)
      }
    },
  }
}

function instantiate(resolution: AiResolution): AiProvider {
  switch (resolution.provider) {
    case 'anthropic':
      return createAnthropicProvider({ apiKey: resolution.apiKey, baseUrl: resolution.baseUrl })
    case 'google':
      return createGoogleProvider({ apiKey: resolution.apiKey, baseUrl: resolution.baseUrl })
    case 'openai':
    case 'openrouter':
    case 'openai-compatible':
      return createOpenAiProvider({
        apiKey: resolution.apiKey,
        baseUrl: resolution.baseUrl,
        provider: resolution.provider,
      })
  }
}

function findApiKey(
  provider: AiProviderName,
  ai: BuddyConfig['ai'],
  env: Record<string, string | undefined>,
): { key: string, source: string } | undefined {
  // The vendor's own key is no substitute for one that a gateway was to get.
  const names = [
    ...(ai?.apiKeyEnv ? [ai.apiKeyEnv] : []),
    ...(ai?.apiKeyEnv && ai.baseUrl ? [] : PROVIDER_KEY_ENV[provider]),
  ]

  for (const name of names) {
    const value = env[name]
    if (value && value.trim().length > 0)
      return { key: value.trim(), source: name }
  }

  return undefined
}

/**
 * Pick the model for a provider.
 *
 * Only Anthropic ships a built-in default and aliases — for other providers a
 * concrete model must be named, because inventing one would silently route
 * requests to a model the user never chose.
 */
function resolveModel(provider: AiProviderName, named: string | undefined): string | undefined {
  if (!named)
    return PROVIDER_DEFAULT_MODEL[provider]
  if (provider === 'anthropic')
    return resolveModelAlias(named)
  return Object.hasOwn(MODEL_ALIASES, named.toLowerCase().trim()) ? undefined : named
}
