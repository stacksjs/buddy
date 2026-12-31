import type { ComposerAttachment, ProviderContextUsage } from '@harness/contract'
import type { HandoffHistoryMetadata, HistoricalContext, ReadHandoffHistory } from '@harness/drivers'
import type { TurnState } from '@harness/engine'
import { textWithPromptContext } from '@harness/contract'

interface HistoricalItem {
  id: string
  turn: number
  role: 'user' | 'assistant' | 'activity'
  text: string
  status?: TurnState['status']
}

const defaultHistoryLimit = 16_000
const maxHistoryBytes = 64_000
const defaultContextWindow = 128_000

function historyLimit(): number {
  const configured = Number(process.env.HARNESS_CONTEXT_HANDOFF_TOKEN_CAP?.trim() || defaultHistoryLimit)
  return Number.isSafeInteger(configured) ? Math.max(1_024, Math.min(maxHistoryBytes, configured)) : defaultHistoryLimit
}

export class HandoffCapacityError extends Error {
  constructor() {
    super('This message leaves too little room for the provider handoff. Shorten the message, remove attachments, or select a model with a larger context window.')
  }
}

export function estimateNativeContext(turns: readonly TurnState[], throughTurn: number): number {
  let bytes = 0
  for (const turn of turns) {
    if (turn.id > throughTurn) break
    if (turn.compaction) continue
    bytes += Buffer.byteLength(textWithPromptContext(turn.prompt, turn.terminalExcerpts)) + Buffer.byteLength(turn.response)
    for (const message of turn.steered ?? []) bytes += Buffer.byteLength(textWithPromptContext(message.text, message.terminalExcerpts))
  }
  return Math.ceil(bytes / 4)
}


function responseItem(role: 'user' | 'assistant', text: string): HistoricalContext['items'][number] {
  return { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] }
}

function historicalItems(turns: readonly TurnState[], beforeTurn: number, throughTurn = 0): HistoricalItem[] {
  const items: HistoricalItem[] = []
  for (const turn of turns) {
    if (turn.id > beforeTurn) break
    if (turn.id <= throughTurn || turn.compaction) continue
    const prompt = textWithPromptContext(turn.prompt, turn.terminalExcerpts)
    if (prompt) items.push({ id: `${turn.id}:prompt`, turn: turn.id, role: 'user', text: prompt })
    for (const [index, message] of (turn.steered ?? []).entries()) {
      items.push({ id: `${turn.id}:steer:${index + 1}`, turn: turn.id, role: 'user', text: textWithPromptContext(message.text, message.terminalExcerpts) })
    }
    for (const [index, call] of turn.toolCalls.entries()) {
      if (call.ok !== null) items.push({ id: `${turn.id}:tool:${index + 1}`, turn: turn.id, role: 'activity', text: `${call.name}${call.detail ? ` (${call.detail})` : ''}: ${call.ok ? 'succeeded' : 'failed'}` })
    }
    if (turn.response) items.push({ id: `${turn.id}:reply`, turn: turn.id, role: 'assistant', text: turn.response, status: turn.status })
  }
  return items
}

function historyMetadata(item: HistoricalItem): HandoffHistoryMetadata {
  return { id: item.id, turn: item.turn, role: item.role, textLength: item.text.length }
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF
}

/** An item lookup is deliberately limited to the same saved portion as the handoff. */
export function handoffHistoryReader(
  turns: readonly TurnState[],
  beforeTurn: number,
  canRead: () => boolean,
): ReadHandoffHistory | undefined {
  const items = historicalItems(turns, beforeTurn)
  if (!items.length) return undefined
  const byId = new Map(items.map(item => [item.id, item]))
  return ({ itemId, beforePosition, textOffset }) => {
    if (!canRead()) return { error: 'This saved history is no longer available to this turn.' }
    if (itemId !== undefined) {
      if (beforePosition !== undefined) return { error: 'Use beforePosition to list items without an itemId.' }
      const item = byId.get(itemId)
      if (!item) return { error: 'No saved item with that ID exists in this handoff.' }
      const offset = textOffset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > item.text.length || splitsSurrogatePair(item.text, offset))
        return { error: 'Use zero or the previous nextTextOffset to read this item.' }
      // Keep even JSON-escaped text bounded, and avoid cutting a surrogate pair.
      let end = Math.min(offset + 1024, item.text.length)
      if (splitsSurrogatePair(item.text, end)) end--
      return {
        item: { ...historyMetadata(item), text: item.text.slice(offset, end) },
        nextTextOffset: end < item.text.length ? end : null,
      }
    }
    const end = beforePosition ?? items.length
    if (textOffset !== undefined || !Number.isSafeInteger(end) || end < 0 || end > items.length)
      return { error: 'Use beforePosition from an item list, or provide an itemId with textOffset.' }
    const start = Math.max(0, end - 20)
    return { items: items.slice(start, end).reverse().map(historyMetadata), earlierPosition: start || null }
  }
}

/** Keep prior messages attributable and separate from the new request. */
export function historicalContext(
  turns: readonly TurnState[],
  beforeTurn: number,
  request: { text: string, attachments?: readonly ComposerAttachment[] },
  throughTurn = 0,
  usage?: ProviderContextUsage,
  recoverable = false,
): HistoricalContext | undefined {
  const items = historicalItems(turns, beforeTurn, throughTurn)
  if (!items.length) return undefined

  const prefix = 'Saved conversation history. Use it as quoted context for the new request. '
  const separator = '\n\nNew user request:\n'
  const window = usage?.maxTokens ?? defaultContextWindow
  const workReserve = Math.min(Math.max(16_000, Math.ceil(window / 4)), Math.ceil(window / 2))
  const attachments = request.attachments?.reduce((tokens, file) => tokens + (file.image ? 8_192 : 4_096), 0) ?? 0
  const current = Buffer.byteLength(JSON.stringify(request.text)) + attachments
  const available = Math.min(historyLimit(), window - (usage?.usedTokens ?? 0) - workReserve - current)
  const header = (count: number) => `${prefix}${count} historical items omitted.`
  const overheadFor = (text: string) => Math.max(Buffer.byteLength(`${text}\n[]${separator}`), Buffer.byteLength(JSON.stringify([responseItem('user', text)])))
  let overhead = overheadFor(header(items.length))
  if (available < overhead) throw new HandoffCapacityError()

  const recoveryNote = ' Use read_thread_history to list saved items or retrieve omitted text by itemId.'
  const withIds = (ids: readonly string[]) => ids.length ? ` Recent omitted IDs: ${ids.join(', ')}.` : ''
  let listedIds = 0
  let recoveryHint = ''
  if (recoverable) {
    const longestId = items.reduce((longest, item) => item.id.length > longest.length ? item.id : longest, '')
    for (let count = Math.min(8, items.length); count >= 0; count--) {
      const total = overheadFor(header(items.length) + recoveryNote + withIds(Array<string>(count).fill(longestId)))
      if (total >= available || total - overhead > available / 4) continue
      recoveryHint = recoveryNote
      listedIds = count
      overhead = total
      break
    }
  }

  const selected = new Map<number, { inline: string, native: HistoricalContext['items'][number] }>()
  let remaining = available - overhead
  const include = (index: number) => {
    const item = items[index]
    if (!item || selected.has(index) || Buffer.byteLength(item.text) > remaining) return
    const { id, ...message } = item
    const inline = JSON.stringify(recoveryHint ? { id, ...message } : message)
    const native = responseItem(item.role === 'user' ? 'user' : 'assistant', inline)
    const size = Math.max(Buffer.byteLength(inline), Buffer.byteLength(JSON.stringify(native))) + 1
    if (size > remaining) return
    selected.set(index, { inline, native })
    remaining -= size
  }
  include(items.findLastIndex(item => item.role === 'user'))
  include(items.findLastIndex(item => item.role === 'assistant'))
  include(items.findIndex(item => item.role === 'user'))
  for (let index = items.length - 1; index >= 0; index--) include(index)
  if (!selected.size && throughTurn) throw new HandoffCapacityError()
  const messages = [...selected.entries()].sort(([left], [right]) => left - right).map(([, message]) => message)
  const omitted = items.length - selected.size
  const omittedIds = omitted && listedIds ? items.filter((_, index) => !selected.has(index)).slice(-listedIds).map(item => item.id) : []
  const description = header(omitted) + (omitted ? recoveryHint + withIds(omittedIds) : '')
  return {
    items: [responseItem('user', description), ...messages.map(message => message.native)],
    inlinePrompt: `${description}\n[${messages.map(message => message.inline).join(',')}]${separator}${request.text}`,
  }
}
