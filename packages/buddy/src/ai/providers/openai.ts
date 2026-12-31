import type { AiCompletionRequest, AiProvider, AiProviderName, AiResponse, AiToolCall } from '../types'
import { fetchWithTimeout } from '../../utils/http'
import { parseJsonAnswer } from '../json'
import { redact } from '../redact'
import { dropUnsetOptionals, toStrictSchema } from '../strict-schema'
import { AiProviderError } from '../types'

const DEFAULT_MAX_TOKENS = 16000
const AI_REQUEST_TIMEOUT_MS = 180_000
const OPENAI_BASE_URL = 'https://api.openai.com/v1'
const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

interface ChatCompletionResponse {
  model?: string
  choices?: Array<{
    finish_reason?: string
    message?: {
      content?: string | null
      refusal?: string | null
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
            schema: toStrictSchema(request.jsonSchema),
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
        // A completion changes nothing, so asking again is safe.
        retryNonIdempotent: true,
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

      const stopReason = choice?.message?.refusal ? 'refusal' : mapStopReason(choice?.finish_reason, toolCalls.length > 0)
      // An answer that was cut off or refused is not malformed, and the stop reason
      // tells the caller which it was.
      const isWhole = stopReason !== 'refusal' && stopReason !== 'max_tokens'
      const shouldParseJson = Boolean(request.jsonSchema) && isWhole && toolCalls.length === 0

      return {
        text,
        toolCalls,
        json: shouldParseJson ? dropUnsetOptionals(parseJsonAnswer(text), request.jsonSchema) : undefined,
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
  switch (reason) {
    // First, because the arguments of a call may be what was cut off.
    case 'length':
      return 'max_tokens'
    case 'content_filter':
      return 'refusal'
    case 'tool_calls':
      return 'tool_use'
    case 'stop':
      return hasToolCalls ? 'tool_use' : 'end'
    default:
      return hasToolCalls ? 'tool_use' : 'other'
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
