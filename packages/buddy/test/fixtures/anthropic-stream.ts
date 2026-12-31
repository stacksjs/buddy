/** A message as the Anthropic API returns it, reduced to what tests set. */
export interface StubbedMessage {
  model?: string
  content?: Array<{ type: string, [key: string]: unknown }>
  stop_reason?: string
  usage?: Record<string, unknown>
  [key: string]: unknown
}

/**
 * Send a message the way the Anthropic API streams it.
 *
 * @param message - The message the SDK should end up with
 * @returns A response for a stubbed `fetch`
 */
export function anthropicStream(message: StubbedMessage): Response {
  const { content = [], stop_reason, usage, ...rest } = message
  const events: Array<{ type: string, [key: string]: unknown }> = [
    { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: 'm', ...rest, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, ...usage } } },
    ...content.flatMap((block, index) => {
      const { text, input, ...start } = block
      return [
        { type: 'content_block_start', index, content_block: block.type === 'tool_use' ? { ...start, input: {} } : { ...start, text: '' } },
        {
          type: 'content_block_delta',
          index,
          delta: block.type === 'tool_use'
            // A string is sent as it is, to stand for arguments cut off half way.
            ? { type: 'input_json_delta', partial_json: typeof input === 'string' ? input : JSON.stringify(input) }
            : { type: 'text_delta', text },
        },
        { type: 'content_block_stop', index },
      ]
    }),
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage?.output_tokens ?? 1 } },
    { type: 'message_stop' },
  ]
  return new Response(
    events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  )
}
