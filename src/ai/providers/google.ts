import type { AiCompletionRequest, AiProvider, AiResponse, AiToolCall } from '../types'
import { fetchWithTimeout } from '../../utils/http'
import { parseJsonAnswer } from '../json'
import { redact } from '../redact'
import { AiProviderError } from '../types'

const DEFAULT_MAX_TOKENS = 16000
const AI_REQUEST_TIMEOUT_MS = 180_000
const GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

/**
 * Gemini's OpenAPI-subset `responseSchema` rejects JSON Schema keywords such as
 * `additionalProperties`. Strip unsupported keys recursively before sending.
 */
function normalizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema))
    return schema.map(normalizeGeminiSchema)
  if (!schema || typeof schema !== 'object')
    return schema

  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'additionalProperties' || key === '$schema')
      continue
    result[key] = normalizeGeminiSchema(value)
  }
  return result
}

interface GeminiResponse {
  modelVersion?: string
  promptFeedback?: { blockReason?: string }
  candidates?: Array<{
    finishReason?: string
    content?: {
      parts?: Array<{
        text?: string
        thought?: boolean
        functionCall?: { name?: string, args?: Record<string, unknown> }
      }>
    }
  }>
  usageMetadata?: {
    promptTokenCount?: number
    candidatesTokenCount?: number
    cachedContentTokenCount?: number
  }
}

/**
 * Google Gemini provider.
 *
 * Gemini's wire format differs enough from the OpenAI shape — `contents` with
 * `parts` rather than `messages`, `model` role rather than `assistant`, tools
 * nested under `functionDeclarations` — that it gets its own mapping rather
 * than a compatibility shim.
 *
 * @param options - API key and optional base URL
 */
export function createGoogleProvider(options: { apiKey: string, baseUrl?: string }): AiProvider {
  const baseUrl = (options.baseUrl ?? GOOGLE_BASE_URL).replace(/\/+$/, '')

  return {
    name: 'google',

    async complete(request: AiCompletionRequest, model: string): Promise<AiResponse> {
      // Gemini refuses a response schema next to function declarations, so
      // there the schema is asked for in words.
      const isSchemaInWords = Boolean(request.jsonSchema && request.tools?.length)
      const system = [
        request.system,
        isSchemaInWords ? `Give your final answer as one JSON object matching this JSON Schema, and nothing else:\n${JSON.stringify(request.jsonSchema)}` : '',
      ].filter(Boolean).join('\n\n')
      const body: Record<string, unknown> = {
        contents: request.messages.map(message => ({
          // Gemini names the assistant role `model`.
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        })),
        generationConfig: {
          maxOutputTokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
          ...(request.jsonSchema && !isSchemaInWords
            ? { responseMimeType: 'application/json', responseSchema: normalizeGeminiSchema(request.jsonSchema) }
            : {}),
        },
      }

      if (system)
        body.systemInstruction = { parts: [{ text: system }] }

      if (request.tools?.length) {
        body.tools = [{
          functionDeclarations: request.tools.map((tool) => {
            const normalized = normalizeGeminiSchema(tool.parameters) as Record<string, unknown> | undefined
            // Gemini rejects function declarations with `type: 'object'` and empty `properties: {}`.
            const isEmptyObject = normalized?.type === 'object'
              && (!normalized.properties || Object.keys(normalized.properties as Record<string, unknown>).length === 0)
            return {
              name: tool.name,
              description: tool.description,
              ...(normalized && !isEmptyObject ? { parameters: normalized } : {}),
            }
          }),
        }]
      }

      const response = await fetchWithTimeout(
        `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'x-goog-api-key': options.apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          timeoutMs: AI_REQUEST_TIMEOUT_MS,
          // A completion changes nothing, so asking again is safe.
          retryNonIdempotent: true,
        },
      )

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new AiProviderError(
          `google request failed: ${response.status} ${response.statusText} ${redact(detail.slice(0, 500))}`.trim(),
          'google',
          response.status,
        )
      }

      const payload = await response.json() as GeminiResponse
      const candidate = payload.candidates?.[0]

      let text = ''
      const toolCalls: AiToolCall[] = []

      for (const [index, part] of (candidate?.content?.parts ?? []).entries()) {
        // Skip Gemini 2.5+ thinking parts so internal chain-of-thought is never mixed into output or JSON.
        if (part.thought)
          continue
        if (part.text)
          text += part.text
        if (part.functionCall?.name) {
          // Gemini does not assign call IDs; synthesize a stable one so the
          // normalized shape can still pair a result with its call.
          toolCalls.push({
            id: `${part.functionCall.name}-${index}`,
            name: part.functionCall.name,
            input: part.functionCall.args ?? {},
          })
        }
      }

      const stopReason = payload.promptFeedback?.blockReason ? 'refusal' : mapStopReason(candidate?.finishReason, toolCalls.length > 0)
      // An answer that was cut off or refused is not malformed, and the stop reason
      // tells the caller which it was.
      const isWhole = stopReason !== 'refusal' && stopReason !== 'max_tokens'
      const shouldParseJson = Boolean(request.jsonSchema) && isWhole && toolCalls.length === 0

      return {
        text,
        toolCalls,
        json: shouldParseJson ? parseJsonAnswer(text) : undefined,
        stopReason,
        usage: {
          inputTokens: payload.usageMetadata?.promptTokenCount ?? 0,
          outputTokens: payload.usageMetadata?.candidatesTokenCount ?? 0,
          ...(payload.usageMetadata?.cachedContentTokenCount != null
            ? { cachedInputTokens: payload.usageMetadata.cachedContentTokenCount }
            : {}),
        },
        model: payload.modelVersion ?? model,
      }
    },
  }
}

function mapStopReason(reason: string | undefined, hasToolCalls: boolean): AiResponse['stopReason'] {
  switch (reason) {
    case 'STOP':
      return hasToolCalls ? 'tool_use' : 'end'
    case 'MAX_TOKENS':
      return 'max_tokens'
    case 'SAFETY':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
      return 'refusal'
    default:
      return hasToolCalls ? 'tool_use' : 'other'
  }
}
