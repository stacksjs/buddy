import type { AiCompletionRequest, AiProvider, AiProviderName, AiResponse, AiToolCall } from '../types'
import { fetchWithTimeout } from '../../utils/http'
import { redact } from '../redact'
import { AiProviderError } from '../types'

const DEFAULT_MAX_TOKENS = 16000
const AI_REQUEST_TIMEOUT_MS = 180_000
const OPENAI_BASE_URL = 'https://api.openai.com/v1'
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

/**
 * OpenAI `strict: true` JSON schemas require every object property to appear in
 * `required` (with optional fields typed as nullable) and `additionalProperties: false`,
 * including nested combinators (`anyOf`/`oneOf`/`allOf`) and `$defs`/`definitions`.
 */
function normalizeOpenAiStrictSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...schema }

  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(result[key])) {
      result[key] = (result[key] as unknown[]).map(branch =>
        branch && typeof branch === 'object'
          ? normalizeOpenAiStrictSchema(branch as Record<string, unknown>)
          : branch,
      )
    }
  }

  for (const defsKey of ['$defs', 'definitions'] as const) {
    if (result[defsKey] && typeof result[defsKey] === 'object' && !Array.isArray(result[defsKey])) {
      result[defsKey] = Object.fromEntries(
        Object.entries(result[defsKey] as Record<string, unknown>).map(([k, v]) => [
          k,
          v && typeof v === 'object' ? normalizeOpenAiStrictSchema(v as Record<string, unknown>) : v,
        ]),
      )
    }
  }

  if (result.type === 'array' && result.items && typeof result.items === 'object') {
    result.items = normalizeOpenAiStrictSchema(result.items as Record<string, unknown>)
  }

  if (result.type === 'object') {
    const rawProps = result.properties && typeof result.properties === 'object' && !Array.isArray(result.properties)
      ? result.properties as Record<string, unknown>
      : {}
    const required = new Set(Array.isArray(result.required) ? result.required as string[] : [])
    const properties = Object.fromEntries(
      Object.entries(rawProps).map(([key, value]) => {
        const child = value && typeof value === 'object'
          ? normalizeOpenAiStrictSchema(value as Record<string, unknown>)
          : value
        return [key, required.has(key) ? child : { anyOf: [child, { type: 'null' }] }]
      }),
    )
    result.properties = properties
    result.required = Object.keys(properties)
    result.additionalProperties = false
  }

  return result
}

interface ChatCompletionResponse {
  model?: string
  choices?: Array<{
    finish_reason?: string
    message?: {
      content?: string | null
      tool_calls?: Array<{ id: string, function?: { name?: string, arguments?: string } }>
    }
  }>
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
}

/**
 * Provider for any OpenAI-compatible chat-completions endpoint.
 *
 * One implementation serves OpenAI, OpenRouter and self-hosted gateways
 * because they share a wire format — which is also why this provider takes a
 * base URL rather than hard-coding a host.
 *
 * @param options - Provider identity, credentials and endpoint
 */
export function createOpenAiProvider(options: {
  apiKey: string
  baseUrl?: string
  provider?: AiProviderName
}): AiProvider {
  const name = options.provider ?? 'openai'
  const baseUrl = (options.baseUrl ?? defaultBaseUrl(name)).replace(/\/+$/, '')

  return {
    name,

    async complete(request: AiCompletionRequest, model: string): Promise<AiResponse> {
      const messages: Array<Record<string, unknown>> = []
      if (request.system)
        messages.push({ role: 'system', content: request.system })
      for (const message of request.messages)
        messages.push({ role: message.role, content: message.content })

      const body: Record<string, unknown> = {
        model,
        messages,
        max_completion_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      }

      if (request.tools?.length) {
        body.tools = request.tools.map(tool => ({
          type: 'function',
          function: { name: tool.name, description: tool.description, parameters: tool.parameters },
        }))
      }

      if (request.jsonSchema) {
        body.response_format = {
          type: 'json_schema',
          json_schema: {
            name: 'response',
            schema: normalizeOpenAiStrictSchema(request.jsonSchema),
            strict: true,
          },
        }
      }

      // OpenAI's API returns 400 if `reasoning_effort` is sent to non-reasoning models
      // like `gpt-4o`. Only attach it for reasoning models when targeting OpenAI directly.
      if (request.effort && (name !== 'openai' || /^(?:o[134]|gpt-5)/i.test(model)))
        body.reasoning_effort = request.effort

      const headers: Record<string, string> = {
        'Authorization': `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
      }
      if (name === 'openrouter') {
        headers['HTTP-Referer'] = 'https://github.com/stacksjs/buddy'
        headers['X-Title'] = 'buddy'
      }

      const response = await fetchWithTimeout(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        timeoutMs: AI_REQUEST_TIMEOUT_MS,
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new AiProviderError(
          `${name} request failed: ${response.status} ${response.statusText} ${redact(detail.slice(0, 500))}`.trim(),
          name,
          response.status,
        )
      }

      const payload = await response.json() as ChatCompletionResponse
      const choice = payload.choices?.[0]
      const text = choice?.message?.content ?? ''

      const toolCalls: AiToolCall[] = (choice?.message?.tool_calls ?? []).map(call => ({
        id: call.id,
        name: call.function?.name ?? '',
        input: safeParseArguments(call.function?.arguments, name),
      }))

      const stopReason = mapStopReason(choice?.finish_reason, toolCalls.length > 0)
      const shouldParseJson = Boolean(request.jsonSchema) && stopReason !== 'refusal' && toolCalls.length === 0

      return {
        text,
        toolCalls,
        json: shouldParseJson ? parseJson(text, name) : undefined,
        stopReason,
        usage: {
          inputTokens: payload.usage?.prompt_tokens ?? 0,
          outputTokens: payload.usage?.completion_tokens ?? 0,
          ...(payload.usage?.prompt_tokens_details?.cached_tokens != null
            ? { cachedInputTokens: payload.usage.prompt_tokens_details.cached_tokens }
            : {}),
        },
        model: payload.model ?? model,
      }
    },
  }
}

function defaultBaseUrl(provider: AiProviderName): string {
  return provider === 'openrouter' ? OPENROUTER_BASE_URL : OPENAI_BASE_URL
}

function mapStopReason(reason: string | undefined, hasToolCalls: boolean): AiResponse['stopReason'] {
  if (hasToolCalls || reason === 'tool_calls')
    return 'tool_use'

  switch (reason) {
    case 'stop':
      return 'end'
    case 'length':
      return 'max_tokens'
    case 'content_filter':
      return 'refusal'
    default:
      return 'other'
  }
}

function safeParseArguments(args: string | undefined, provider: AiProviderName): Record<string, unknown> {
  if (!args)
    return {}

  try {
    const parsed: unknown = JSON.parse(args)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new AiProviderError('Model returned non-object JSON tool arguments', provider)
    return parsed as Record<string, unknown>
  }
  catch (error) {
    if (error instanceof AiProviderError)
      throw error
    throw new AiProviderError('Model returned malformed JSON tool arguments', provider)
  }
}

function parseJson(text: string, provider: AiProviderName): unknown {
  try {
    return JSON.parse(text)
  }
  catch {
    throw new AiProviderError('Model returned malformed JSON for a schema-constrained request', provider)
  }
}
