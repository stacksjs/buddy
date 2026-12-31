import type Anthropic from '@anthropic-ai/sdk'
import type { AiCompletionRequest, AiProvider, AiResponse, AiToolCall } from '../types'
import { supportsEffort } from '../aliases'
import { toAnthropicSchema } from '../anthropic-schema'
import { parseJsonAnswer } from '../json'
import { AiProviderError } from '../types'

/**
 * Default output ceiling, which covers the model's thinking as well as its
 * answer. Every model since Claude 4.5 allows this much.
 */
const DEFAULT_MAX_TOKENS = 64_000

/** Ceiling on one request, from sending it to the last of the answer. */
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Anthropic provider, backed by the official SDK.
 *
 * The SDK is used rather than raw fetch because it tracks the API's evolving
 * request surface — thinking configuration, effort, structured outputs and
 * error typing all changed shape across recent model generations.
 *
 * @param options - API key and optional gateway base URL
 * @returns A provider ready to complete requests
 */
export function createAnthropicProvider(options: { apiKey: string, baseUrl?: string }): AiProvider {
  let client: Anthropic | undefined

  /**
   * Resolve the SDK on first use, not at import time.
   *
   * The SDK is an optional peer: it is 7 MB installed, and buddy reaches
   * for Anthropic only when a run both enables AI and resolves to this
   * provider. A static import would put those bytes in every install of every
   * project that merely has buddy in its dev tooling — the overwhelmingly
   * common case, and one that never constructs a provider at all.
   */
  async function getClient(): Promise<Anthropic> {
    if (client)
      return client

    let AnthropicCtor: typeof Anthropic
    try {
      AnthropicCtor = (await import('@anthropic-ai/sdk')).default
    }
    catch {
      throw new AiProviderError(
        'The Anthropic provider needs @anthropic-ai/sdk, which is an optional peer dependency.\n'
        + 'Install it with: bun add @anthropic-ai/sdk',
        'anthropic',
      )
    }

    client = new AnthropicCtor({
      apiKey: options.apiKey,
      timeout: 180_000,
      ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
    })
    return client
  }

  return {
    name: 'anthropic',

    async complete(request: AiCompletionRequest, model: string): Promise<AiResponse> {
      const outputConfig: Record<string, unknown> = {}
      if (request.effort && supportsEffort(model))
        outputConfig.effort = request.effort
      if (request.jsonSchema)
        outputConfig.format = { type: 'json_schema', schema: toAnthropicSchema(request.jsonSchema) }

      let response: Anthropic.Message
      try {
        // Streamed because a long answer outlasts the time a proxy, or the SDK,
        // waits for a response that has sent nothing yet.
        response = await (await getClient()).messages.stream({
          model,
          max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
          ...(request.system ? { system: cacheable(request.system, request.willContinue) } : {}),
          messages: request.messages.map((message, index) => ({
            role: message.role,
            content: cacheable(message.content, request.willContinue && index === request.messages.length - 1),
          })),
          ...(request.tools?.length
            ? {
                tools: request.tools.map(tool => ({
                  name: tool.name,
                  description: tool.description,
                  input_schema: tool.parameters as Anthropic.Tool['input_schema'],
                })),
              }
            : {}),
          ...(Object.keys(outputConfig).length > 0 ? { output_config: outputConfig } : {}),
        } as Anthropic.MessageStreamParams, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).finalMessage()
      }
      catch (error) {
        if (error instanceof AiProviderError)
          throw error
        const status = typeof (error as { status?: unknown })?.status === 'number'
          ? (error as { status: number }).status
          : undefined
        throw new AiProviderError(
          error instanceof Error ? error.message : String(error),
          'anthropic',
          status,
        )
      }

      let text = ''
      const toolCalls: AiToolCall[] = []

      for (const block of response.content) {
        if (block.type === 'text')
          text += block.text
        else if (block.type === 'tool_use')
          toolCalls.push({ id: block.id, name: block.name, input: block.input as Record<string, unknown> })
      }

      const stopReason = mapStopReason(response.stop_reason)
      const shouldParseJson = request.jsonSchema !== undefined && stopReason === 'end'

      return {
        text,
        toolCalls,
        json: shouldParseJson ? parseJsonAnswer(text) : undefined,
        stopReason,
        usage: {
          // Reported apart from the tokens that were read from the cache or
          // written to it.
          inputTokens: response.usage.input_tokens
            + (response.usage.cache_read_input_tokens ?? 0)
            + (response.usage.cache_creation_input_tokens ?? 0),
          outputTokens: response.usage.output_tokens,
          ...(response.usage.cache_read_input_tokens != null
            ? { cachedInputTokens: response.usage.cache_read_input_tokens }
            : {}),
        },
        model: response.model,
      }
    },
  }
}

/**
 * Mark text as the end of a prefix to keep in the prompt cache.
 *
 * The next request finds the longest prefix it shares with an earlier one, so
 * marking the instructions and the newest message covers a whole conversation.
 * The API rejects the marker on an empty block.
 */
function cacheable(text: string, isMarked: boolean | undefined): string | Anthropic.TextBlockParam[] {
  return isMarked && text.trim()
    ? [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]
    : text
}

/**
 * Map Anthropic's stop reasons onto the normalized set.
 *
 * `refusal` is preserved rather than folded into `other`: a refusal returns a
 * successful HTTP response with empty or partial content, so a caller that
 * cannot tell it apart will read the empty content as a valid answer. The rest,
 * such as `schema_enforcement_failed`, are answers to discard.
 */
function mapStopReason(reason: string | null): AiResponse['stopReason'] {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end'
    case 'tool_use':
      return 'tool_use'
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens'
    case 'refusal':
      return 'refusal'
    default:
      return 'other'
  }
}
