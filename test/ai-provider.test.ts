import type { BuddyConfig } from '../src/types'
import type { StubbedMessage } from './fixtures/anthropic-stream'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { dropUnsetOptionals } from '../src/ai/strict-schema'
import { resolveModelAlias, supportsEffort } from '../src/ai/aliases'
import { createAiClient, resolveAiProvider } from '../src/ai/client'
import { createGoogleProvider } from '../src/ai/providers/google'
import { createOpenAiProvider } from '../src/ai/providers/openai'
import { redact, redactDeep, redactError } from '../src/ai/redact'
import { AiBudgetExceededError, AiProviderError } from '../src/ai/types'
import { describeAiUsage } from '../src/ai/usage'
import { anthropicStream } from './fixtures/anthropic-stream'

/** Env vars the resolver reads, cleared between tests so runs are isolated. */
const KEY_VARS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'OPENAI_COMPATIBLE_API_KEY',
  'BUDDY_MODEL',
  'CUSTOM_KEY_VAR',
]

let savedEnv: Record<string, string | undefined> = {}
const realFetch = globalThis.fetch

function stubFetch(payload: unknown, init: { status?: number } = {}): Array<{ url: string, body: unknown }> {
  const calls: Array<{ url: string, body: unknown }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, req?: RequestInit) => {
    const rawBody = typeof req?.body === 'string' ? JSON.parse(req.body) : req?.body
    calls.push({ url: String(input), body: rawBody })
    if ((payload as { type?: string }).type === 'message')
      return anthropicStream(payload as StubbedMessage)
    return new Response(JSON.stringify(payload), {
      status: init.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return calls
}

beforeEach(() => {
  savedEnv = Object.fromEntries(KEY_VARS.map(name => [name, process.env[name]]))
  for (const name of KEY_VARS)
    delete process.env[name]
})

afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined)
      delete process.env[name]
    else
      process.env[name] = value
  }
  globalThis.fetch = realFetch
})

describe('model aliases', () => {
  it('success case - resolves short aliases to concrete models', () => {
    expect(resolveModelAlias('opus')).toBe('claude-opus-5-6')
    expect(resolveModelAlias('sonnet')).toBe('claude-sonnet-5-6')
    expect(resolveModelAlias('haiku')).toBe('claude-haiku-5-5')
  })

  it('edge case - is case and whitespace insensitive', () => {
    expect(resolveModelAlias('  Opus ')).toBe('claude-opus-5-6')
  })

  it('edge case - passes unknown models through unchanged', () => {
    // A model released after this table was written must still be usable.
    expect(resolveModelAlias('some-future-model-9')).toBe('some-future-model-9')
  })
})

describe('provider resolution', () => {
  it('failure case - returns null when no key is present', () => {
    expect(resolveAiProvider({})).toBeNull()
  })

  it('failure case - returns null when explicitly disabled', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

    expect(resolveAiProvider({ ai: { enabled: false } })).toBeNull()
  })

  it('success case - auto-selects the first provider with a key', () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'

    const resolution = resolveAiProvider({ ai: { model: 'gpt-test' } })

    expect(resolution?.provider).toBe('openai')
    expect(resolution?.model).toBe('gpt-test')
  })

  it('success case - prefers anthropic when several keys are present', () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

    expect(resolveAiProvider({})?.provider).toBe('anthropic')
  })

  it('success case - honours an explicit provider', () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

    const resolution = resolveAiProvider({ ai: { provider: 'openai', model: 'gpt-test' } })

    expect(resolution?.provider).toBe('openai')
  })

  it('success case - defaults anthropic to a concrete model', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

    expect(resolveAiProvider({})?.model).toBe('claude-opus-5-6')
  })

  it.each([
    [{ model: 'gpt-5.2' }, 'openai'],
    [{ model: 'gemini-3-pro' }, 'google'],
    [{ model: 'haiku' }, 'anthropic'],
    [{ model: 'claude-opus-5-5', apiKeyEnv: 'TEAM_KEY' }, 'anthropic'],
    [{ model: 'llama' }, 'anthropic'],
  ])('success case - %o goes to %s', (ai, provider) => {
    const env = { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GEMINI_API_KEY: 'g', TEAM_KEY: 't' }
    expect(resolveAiProvider({ ai }, env)?.provider).toBe(provider as never)
  })

  it.each([
    ['a key of nobody in particular', { apiKeyEnv: 'TEAM_KEY', model: 'llama' }],
    ['an endpoint that several keys could be for', { baseUrl: 'https://gateway.test', model: 'llama' }],
    ['a gateway whose own key is missing', { provider: 'anthropic', baseUrl: 'https://gateway.test', apiKeyEnv: 'MISSING' }],
    ['an endpoint that is not OpenAI', { provider: 'openai-compatible', baseUrl: 'https://gateway.test', model: 'llama' }],
    ['an alias another provider does not know', { provider: 'openai', model: 'opus' }],
  ] as const)('failure case - sends no key to %s', (_, ai) => {
    expect(resolveAiProvider({ ai }, { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', TEAM_KEY: 't' })).toBeNull()
  })

  it('failure case - skips a provider with a key but no resolvable model', () => {
    // Only Anthropic ships a default model; inventing one for another vendor
    // would route requests to a model the user never chose.
    process.env.OPENAI_API_KEY = 'sk-openai-test'

    expect(resolveAiProvider({ ai: { provider: 'openai' } })).toBeNull()
  })

  it('success case - reads a custom key environment variable', () => {
    process.env.CUSTOM_KEY_VAR = 'sk-custom-test'

    const resolution = resolveAiProvider({ ai: { provider: 'anthropic', apiKeyEnv: 'CUSTOM_KEY_VAR' } })

    expect(resolution?.apiKey).toBe('sk-custom-test')
  })

  it('success case - BUDDY_MODEL overrides the configured model', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    process.env.BUDDY_MODEL = 'haiku'

    expect(resolveAiProvider({ ai: { model: 'opus' } })?.model).toBe('claude-haiku-5-5')
  })

  it('edge case - treats a blank key as absent', () => {
    process.env.ANTHROPIC_API_KEY = '   '

    expect(resolveAiProvider({})).toBeNull()
  })
})

describe('createAiClient', () => {
  it('failure case - returns null rather than throwing with no key', () => {
    // Graceful absence: the dependency bot must work with no AI configured.
    expect(createAiClient({})).toBeNull()
  })

  it('success case - reports the resolved provider and model', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'

    const client = createAiClient({})

    expect(client?.provider).toBe('anthropic')
    expect(client?.model).toBe('claude-opus-5-6')
  })
})

describe('openAI-compatible provider', () => {
  const config: BuddyConfig = { ai: { provider: 'openai', model: 'test-model' } }

  it('success case - maps a chat completion onto the normalized shape', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({
      model: 'test-model',
      choices: [{ finish_reason: 'stop', message: { content: 'hello there' } }],
      usage: { prompt_tokens: 12, completion_tokens: 4 },
    })

    const response = await createAiClient(config)!.complete({
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(response.text).toBe('hello there')
    expect(response.stopReason).toBe('end')
    expect(response.usage).toEqual({ inputTokens: 12, outputTokens: 4 })
    expect(response.model).toBe('test-model')
  })

  it('success case - normalizes tool calls', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          content: null,
          tool_calls: [{ id: 'call_1', function: { name: 'get_diff', arguments: '{"pr":42}' } }],
        },
      }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    })

    const response = await createAiClient(config)!.complete({
      messages: [{ role: 'user', content: 'review' }],
      tools: [{ name: 'get_diff', description: 'Fetch a diff', parameters: { type: 'object' } }],
    })

    expect(response.stopReason).toBe('tool_use')
    expect(response.toolCalls).toEqual([{ id: 'call_1', name: 'get_diff', input: { pr: 42 } }])
  })

  it('success case - parses structured output', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({
      choices: [{ finish_reason: 'stop', message: { content: '{"severity":"major"}' } }],
      usage: {},
    })

    const response = await createAiClient(config)!.complete({
      messages: [{ role: 'user', content: 'classify' }],
      jsonSchema: { type: 'object', properties: { severity: { type: 'string' } } },
    })

    expect(response.json).toEqual({ severity: 'major' })
  })

  it('failure case - says when an answer was cut off or refused instead of calling it malformed', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    process.env.GEMINI_API_KEY = 'g'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const anthropic = { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: '{"a":' }], usage: { input_tokens: 1, output_tokens: 1 } }
    const answers = [
      ['openai', { choices: [{ finish_reason: 'length', message: { content: '{"a":' } }] }, 'max_tokens'],
      ['openai', { choices: [{ finish_reason: 'stop', message: { content: null, refusal: 'No.' } }] }, 'refusal'],
      ['google', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"a":' }] } }] }, 'max_tokens'],
      ['google', { promptFeedback: { blockReason: 'SAFETY' } }, 'refusal'],
      ['anthropic', { ...anthropic, stop_reason: 'max_tokens' }, 'max_tokens'],
    ] as const

    for (const [provider, payload, stopReason] of answers) {
      stubFetch(payload)
      const response = await createAiClient({ ai: { provider, model: 'm' } } as BuddyConfig)!.complete({
        messages: [{ role: 'user', content: 'classify' }],
        jsonSchema: { type: 'object' },
      })
      expect([provider, response.stopReason, response.json]).toEqual([provider, stopReason, undefined])
    }
  })

  it('failure case - never passes off a cut-off tool call as one to run', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    process.env.GEMINI_API_KEY = 'g'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const call = { type: 'tool_use', id: 't', name: 'write_file' }
    const answers = [
      ['openai', { choices: [{ finish_reason: 'length', message: { tool_calls: [{ id: 't', function: { name: 'write_file', arguments: '{"path":"a.ts"}' } }] } }] }, 'max_tokens'],
      ['google', { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ functionCall: { name: 'write_file', args: {} } }] } }] }, 'max_tokens'],
      ['anthropic', { type: 'message', content: [{ ...call, input: '{"path":"a.ts","content":"const a' }], stop_reason: 'max_tokens' }, 'max_tokens'],
      ['anthropic', { type: 'message', content: [{ ...call, input: { path: 'a.ts' } }], stop_reason: 'model_context_window_exceeded' }, 'max_tokens'],
      ['anthropic', { type: 'message', content: [{ ...call, input: { path: 'a.ts' } }], stop_reason: 'schema_enforcement_failed' }, 'other'],
      ['anthropic', { type: 'message', content: [{ ...call, input: { path: 'a.ts' } }], stop_reason: 'tool_use' }, 'tool_use'],
    ] as const

    for (const [provider, payload, stopReason] of answers) {
      stubFetch(payload)
      const response = await createAiClient({ ai: { provider, model: 'm' } } as BuddyConfig)!.complete({ messages: [{ role: 'user', content: 'go' }] })
      expect([provider, response.stopReason, response.toolCalls.length]).toEqual([provider, stopReason, 1])
    }
  })

  it('failure case - hands back an answer that is not JSON, so the caller can ask again', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    process.env.GEMINI_API_KEY = 'g'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const wire = (text: string) => ({
      openai: { choices: [{ finish_reason: 'stop', message: { content: text } }] },
      google: { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] },
      anthropic: { id: 'm', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } },
    })

    for (const provider of ['openai', 'google', 'anthropic'] as const) {
      for (const [text, json] of [['not json', undefined], ['Here it is:\n```json\n{"a":1}\n```', { a: 1 }]] as const) {
        stubFetch(wire(text)[provider])
        const response = await createAiClient({ ai: { provider, model: 'm' } } as BuddyConfig)!.complete({
          messages: [{ role: 'user', content: 'classify' }],
          jsonSchema: { type: 'object' },
        })
        expect([provider, response.text, response.json]).toEqual([provider, text, json])
      }
    }
  })

  it('success case - asks again after a server error', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    process.env.GEMINI_API_KEY = 'g'
    for (const [provider, payload] of [
      ['openai', { choices: [{ finish_reason: 'stop', message: { content: 'hi' } }] }],
      ['google', { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'hi' }] } }] }],
    ] as const) {
      let requests = 0
      globalThis.fetch = (async () => ++requests === 1
        ? new Response('overloaded', { status: 503, headers: { 'retry-after': '0' } })
        : Response.json(payload)) as unknown as typeof fetch

      const response = await createAiClient({ ai: { provider, model: 'm' } } as BuddyConfig)!.complete({ messages: [{ role: 'user', content: 'hi' }] })
      expect([provider, response.text, requests]).toEqual([provider, 'hi', 2])
    }
  })

  it('failure case - surfaces an HTTP error without leaking the key', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-supersecretvalue12345'
    globalThis.fetch = (async () => new Response(
      'invalid api key sk-openai-supersecretvalue12345',
      { status: 401, statusText: 'Unauthorized' },
    )) as unknown as typeof fetch

    const promise = createAiClient(config)!.complete({ messages: [{ role: 'user', content: 'hi' }] })

    await expect(promise).rejects.toThrow(AiProviderError)
    await promise.catch((error: AiProviderError) => {
      expect(error.status).toBe(401)
      expect(error.message).not.toContain('supersecretvalue')
    })
  })

  it('edge case - maps a length stop to max_tokens', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({ choices: [{ finish_reason: 'length', message: { content: 'trunc' } }], usage: {} })

    const response = await createAiClient(config)!.complete({ messages: [{ role: 'user', content: 'hi' }] })

    expect(response.stopReason).toBe('max_tokens')
  })

  it('success case - normalizes optional fields for OpenAI strict structured output', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    const calls = stubFetch({
      choices: [{ finish_reason: 'stop', message: { content: '{"summary":"ok","suggestion":null}' } }],
      usage: {},
    })

    const response = await createAiClient(config)!.complete({
      messages: [{ role: 'user', content: 'review' }],
      jsonSchema: {
        type: 'object',
        properties: {
          summary: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['summary'],
      },
    })

    const sent = calls[0].body as any
    expect(sent.response_format.json_schema.strict).toBe(true)
    expect(sent.response_format.json_schema.schema.additionalProperties).toBe(false)
    expect(sent.response_format.json_schema.schema.required).toEqual(['summary', 'suggestion'])
    expect(sent.response_format.json_schema.schema.properties.suggestion).toEqual({
      anyOf: [{ type: 'string' }, { type: 'null' }],
    })
    // The caller's schema said "a string or nothing", so nothing is what it gets.
    expect(response.json).toEqual({ summary: 'ok' })
  })

  it('edge case - only drops nulls that stand for an omitted property', () => {
    const schema = {
      type: 'object',
      properties: {
        verdict: { type: ['string', 'null'] },
        items: { type: 'array', items: { type: 'object', properties: { note: { type: 'string' } } } },
      },
      required: ['verdict', 'items'],
    }

    expect(dropUnsetOptionals({ verdict: null, items: [{ note: null }, { note: 'kept' }], extra: null }, schema))
      .toEqual({ verdict: null, items: [{}, { note: 'kept' }], extra: null })
  })
})

describe('google provider', () => {
  it('success case - maps a Gemini response onto the normalized shape', async () => {
    stubFetch({
      modelVersion: 'gemini-test',
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'hello' }] } }],
      usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 },
    })

    const response = await createGoogleProvider({ apiKey: 'AIzaTestKeyValue00000' })
      .complete({ messages: [{ role: 'user', content: 'hi' }] }, 'gemini-test')

    expect(response.text).toBe('hello')
    expect(response.stopReason).toBe('end')
    expect(response.usage).toEqual({ inputTokens: 7, outputTokens: 3 })
  })

  it('success case - normalizes function calls and synthesizes IDs', async () => {
    // Gemini assigns no call IDs, so the layer supplies stable ones.
    stubFetch({
      candidates: [{
        content: { parts: [{ functionCall: { name: 'lookup', args: { pkg: 'react' } } }] },
      }],
    })

    const response = await createGoogleProvider({ apiKey: 'AIzaTestKeyValue00000' })
      .complete({ messages: [{ role: 'user', content: 'hi' }] }, 'gemini-test')

    expect(response.stopReason).toBe('tool_use')
    expect(response.toolCalls[0]).toMatchObject({ name: 'lookup', input: { pkg: 'react' } })
    expect(response.toolCalls[0].id).toBeTruthy()
  })

  it('edge case - maps a safety stop to refusal', async () => {
    stubFetch({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] })

    const response = await createGoogleProvider({ apiKey: 'AIzaTestKeyValue00000' })
      .complete({ messages: [{ role: 'user', content: 'hi' }] }, 'gemini-test')

    expect(response.stopReason).toBe('refusal')
  })

  it('success case - asks for the schema in words next to tools, which Gemini cannot combine', async () => {
    let body: any
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body))
      return Response.json({ candidates: [{ content: { parts: [{ text: '```json\n{"summary":"fine"}\n```' }] }, finishReason: 'STOP' }] })
    }) as unknown as typeof fetch

    const response = await createGoogleProvider({ apiKey: 'AIzaTestKeyValue00000' }).complete({
      system: 'Review this.',
      messages: [{ role: 'user', content: 'x' }],
      jsonSchema: { type: 'object', properties: { summary: { type: 'string' } } },
      tools: [{ name: 'read_file', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    }, 'm')

    expect(body.generationConfig.responseSchema).toBeUndefined()
    expect(body.generationConfig.responseMimeType).toBeUndefined()
    expect(body.systemInstruction.parts[0].text).toStartWith('Review this.')
    expect(body.systemInstruction.parts[0].text).toContain('"summary"')
    expect(body.tools[0].functionDeclarations).toHaveLength(1)
    expect(response.json).toEqual({ summary: 'fine' })
  })

  it('success case - strips additionalProperties from Gemini responseSchema', async () => {
    const calls = stubFetch({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } }],
    })

    const response = await createGoogleProvider({ apiKey: 'AIzaTestKeyValue00000' }).complete({
      messages: [{ role: 'user', content: 'check' }],
      jsonSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          nested: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } },
        },
      },
    }, 'gemini-test')

    const sent = calls[0].body as any
    expect(response.json).toEqual({ ok: true })
    expect(sent.generationConfig.responseSchema.additionalProperties).toBeUndefined()
    expect(sent.generationConfig.responseSchema.properties.nested.additionalProperties).toBeUndefined()
  })
})

describe('anthropic provider', () => {
  it('success case - maps a message onto the normalized shape', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    stubFetch({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [{ type: 'text', text: 'looks good' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 20, output_tokens: 5 },
    })

    const response = await createAiClient({})!.complete({
      messages: [{ role: 'user', content: 'review this' }],
    })

    expect(response.text).toBe('looks good')
    expect(response.stopReason).toBe('end')
    expect(response.usage).toEqual({ inputTokens: 20, outputTokens: 5 })
  })

  it('success case - normalizes tool_use blocks', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    stubFetch({
      id: 'msg_2',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 8 },
    })

    const response = await createAiClient({})!.complete({
      messages: [{ role: 'user', content: 'read it' }],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
    })

    expect(response.stopReason).toBe('tool_use')
    expect(response.toolCalls).toEqual([{ id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } }])
    expect(response.text).toBe('checking')
  })

  it('edge case - preserves a refusal rather than reading it as an answer', async () => {
    // A refusal returns HTTP 200 with empty content; folding it into `end`
    // would make an empty answer look like a valid one.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    stubFetch({
      id: 'msg_3',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [],
      stop_reason: 'refusal',
      usage: { input_tokens: 4, output_tokens: 0 },
    })

    const response = await createAiClient({})!.complete({
      messages: [{ role: 'user', content: 'something declined' }],
    })

    expect(response.stopReason).toBe('refusal')
    expect(response.text).toBe('')
  })

  it('success case - reports cached input tokens when present', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    stubFetch({
      id: 'msg_4',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 900 },
    })

    const response = await createAiClient({})!.complete({
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(response.usage).toEqual({ inputTokens: 903, outputTokens: 1, cachedInputTokens: 900 })
  })

  it('success case - caches a conversation that goes on, and nothing else', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const calls = stubFetch({
      id: 'msg_5',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 1 },
    })
    const request = {
      system: 'rules',
      messages: [{ role: 'user' as const, content: 'first' }, { role: 'user' as const, content: 'second' }],
    }
    const client = createAiClient({})!

    await client.complete({ ...request, willContinue: true })
    await client.complete(request)

    const marked = (text: string) => [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]
    expect(calls[0]!.body).toMatchObject({
      system: marked('rules'),
      messages: [{ role: 'user', content: 'first' }, { role: 'user', content: marked('second') }],
    })
    expect(calls[1]!.body).toMatchObject(request)
  })

  it('edge case - the remaining stop reasons land in the normalized set', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    const cases: Array<[string, string]> = [
      ['stop_sequence', 'end'],
      ['max_tokens', 'max_tokens'],
      ['something_new', 'other'],
    ]

    for (const [wire, normalized] of cases) {
      stubFetch({
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-6',
        content: [{ type: 'text', text: 'x' }],
        stop_reason: wire,
        usage: { input_tokens: 1, output_tokens: 1 },
      })

      const response = await createAiClient({})!.complete({ messages: [{ role: 'user', content: 'hi' }] })
      expect(response.stopReason).toBe(normalized as never)
    }
  })

  it('success case - parses json only for schema-constrained requests', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    stubFetch({
      id: 'msg',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5-6',
      content: [{ type: 'text', text: '{"answer":42}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    })

    const unconstrained = await createAiClient({})!.complete({ messages: [{ role: 'user', content: 'hi' }] })
    expect(unconstrained.json).toBeUndefined()

    const constrained = await createAiClient({})!.complete({
      messages: [{ role: 'user', content: 'hi' }],
      jsonSchema: { type: 'object' },
    })
    expect(constrained.json).toEqual({ answer: 42 })
  })

  it('success case - sends system, tools and the output config on the wire', async () => {
    // Asserted at the fetch layer, through the real SDK — a second
    // `mock.module('@anthropic-ai/sdk')` owner would clobber this suite's
    // stubs process-wide, which is the same landmine the node:fs mock was.
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test'
    let body: any
    globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
      const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined)
      body = raw ? JSON.parse(String(raw)) : undefined
      return anthropicStream({
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-6',
        content: [{ type: 'text', text: '{}' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      })
    }) as unknown as typeof fetch

    await createAiClient({})!.complete({
      system: 'be brief',
      effort: 'low',
      jsonSchema: { type: 'object' },
      tools: [{ name: 'grep', description: 'search', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(body.model).toBe('claude-opus-5-6')
    expect(body.system).toBe('be brief')
    expect(body).toMatchObject({ stream: true, max_tokens: 64_000 })
    expect(body.tools).toEqual([{ name: 'grep', description: 'search', input_schema: { type: 'object' } }])
    expect(body.output_config).toEqual({ effort: 'low', format: { type: 'json_schema', schema: { type: 'object', additionalProperties: false } } })
  })
})

describe('supportsEffort', () => {
  it.each(['claude-haiku-4-5', 'claude-sonnet-4-5-20250929', 'claude-opus-4-1', 'claude-opus-4-20250514', 'claude-3-7-sonnet-latest'])('failure case - %s refuses it', (model) => {
    expect(supportsEffort(model)).toBe(false)
  })

  it.each(['claude-opus-4-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-opus-5-6', 'claude-sonnet-5', 'my-gateway-model'])('success case - %s takes it', (model) => {
    expect(supportsEffort(model)).toBe(true)
  })
})

describe('token budget', () => {
  it('failure case - refuses further requests once the budget is spent', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 100 },
    })

    const client = createAiClient({
      ai: { provider: 'openai', model: 'test-model', maxTokensPerRun: 50 },
    })!

    await client.complete({ messages: [{ role: 'user', content: 'first' }] })
    expect(client.tokensUsed).toBe(100)

    // Checked before the call, so an exhausted budget cannot overspend again.
    await expect(client.complete({ messages: [{ role: 'user', content: 'second' }] }))
      .rejects.toThrow(AiBudgetExceededError)
  })

  it('failure case - refuses further requests once the input budget is spent', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 60 } },
    })
    const client = createAiClient({ ai: { provider: 'openai', model: 'test-model', maxInputTokensPerRun: 80 } })!
    const ask = () => client.complete({ messages: [{ role: 'user', content: 'hi' }] })

    await ask()
    await ask()
    await expect(ask()).rejects.toThrow('80 of 80 input tokens used')
    expect(describeAiUsage()).toMatch(/^🧮 AI usage: \d+ requests, [\d,]+ input tokens \([\d,]+ from the cache\), [\d,]+ output tokens$/)
  })

  it('success case - accumulates output tokens across requests', async () => {
    process.env.OPENAI_API_KEY = 'sk-openai-test'
    stubFetch({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 10 },
    })

    const client = createAiClient({ ai: { provider: 'openai', model: 'test-model' } })!
    await client.complete({ messages: [{ role: 'user', content: 'a' }] })
    await client.complete({ messages: [{ role: 'user', content: 'b' }] })

    expect(client.tokensUsed).toBe(20)
  })
})

describe('secret redaction', () => {
  it('success case - masks provider API keys including underscores', () => {
    expect(redact('failed with sk-ant-api03-abcdef_ghijkl_mnopqrstuv')).toBe('failed with [redacted]')
    expect(redact('failed with sk-proj-abc_def_1234567890abcdef')).toBe('failed with [redacted]')
    expect(redact('key AIzaSyABCDEFGHIJKLMNOPQRSTUVWX')).toBe('key [redacted]')
  })

  it('success case - masks bearer/basic headers, VCS, cloud, npm, slack, URL creds, and PEM keys', () => {
    expect(redact('Authorization: Bearer abcdefghijklmnopqrstuvwxyz')).toBe('Authorization: Bearer [redacted]')
    expect(redact('Authorization: Basic dXNlcjpwYXNzd29yZDEyMzQ1')).toBe('Authorization: Basic [redacted]')
    expect(redact('token ghp_abcdefghijklmnopqrstuvwxyz1234')).toBe('token [redacted]')
    expect(redact('token github_pat_11ABCDEFG_0123456789abcdef')).toBe('token [redacted]')
    expect(redact('gitlab glpat-abcdef1234567890_-xy')).toBe('gitlab [redacted]')
    expect(redact('npm npm_1234567890abcdefghijklmnopqrst')).toBe('npm [redacted]')
    expect(redact('aws AKIAIOSFODNN7EXAMPLE')).toBe('aws [redacted]')
    expect(redact('slack xoxb-1234567890-abcdef')).toBe('slack [redacted]')
    expect(redact('clone https://x-access-token:ghs_secret1234@github.com/org/repo.git')).toBe('clone https://x-access-token:[redacted]@github.com/org/repo.git')
    expect(redact('-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----')).toBe('[redacted]')
  })

  it('success case - keeps the key name in assignment-shaped matches', () => {
    // The log should still say which credential was involved.
    const masked = redact('GITHUB_TOKEN=abcdefghijklmnop')

    expect(masked).toContain('GITHUB_TOKEN')
    expect(masked).not.toContain('abcdefghijklmnop')
  })

  it('edge case - leaves ordinary text alone', () => {
    for (const text of [
      'updated typescript from 5.8.2 to 5.8.3',
      '`const token = getToken(request)` is never awaited',
      'const apiKey = process.env.OPENAI_API_KEY',
      'token: refreshToken is null when the network fails',
      'password = config.database.password;',
      'GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
      'run with API_KEY=$OPENAI_KEY',
      'GH_TOKEN="$GITHUB_TOKEN" gh pr list',
      'const headers = { token: authToken }',
      'this.password = userPassword;',
      '$password = $request->password;',
      'api_key=os.environ["OPENAI_KEY"]',
      `fetch(url, { credentials: 'same-origin' })`,
      'maxTokens: 1000000000',
    ])
      expect(redact(text)).toBe(text)
  })

  it('failure case - still masks values that only resemble code', () => {
    for (const text of ['password=correcthorse', 'password: correcthorse', 'TOKEN=abc.def.ghi', 'secret: "refreshToken"', 'api_key = a1b2c3d4e5f6', `token: ${'token'.repeat(30)}`])
      expect(redact(text)).toContain('[redacted]')
  })

  it('failure case - masks a password however much it reads like a name', () => {
    for (const [text, secret] of [
      ['password: supersecretpassword', 'supersecretpassword'],
      ['DB_PASSWORD: my_password', 'my_password'],
      ['DB_PASSWORD=$ecretP4ssw0rd!', 'ecretP4ssw0rd'],
      ['password: $ecretpassword', 'ecretpassword'],
      ['login failed (password: my_password, user: bob)', 'my_password'],
      ['password: correct.horse.battery', 'horse'],
      ['Server=db;Password=my_password;', 'my_password'],
      ['  admin_password: "$ecretPassword"', 'ecretPassword'],
      ['DB_PASSWORD=${DB_PASSWORD:-hunter2hunter2}', 'hunter2'],
      ['pin_password: 1234567890', '1234567890'],
    ])
      expect(redact(text!)).not.toContain(secret!)
  })

  it('success case - walks nested structures', () => {
    const masked = redactDeep({ nested: ['sk-ant-api03-abcdefghijklmnopqrstuv'], count: 2 }) as any

    expect(masked.nested[0]).toBe('[redacted]')
    expect(masked.count).toBe(2)
  })

  it('success case - redacts thrown errors', () => {
    expect(redactError(new Error('bad key sk-ant-api03-abcdefghijklmnopqrstuv'))).toBe('bad key [redacted]')
    expect(redactError('plain failure')).toBe('plain failure')
  })
})
