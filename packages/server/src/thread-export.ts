/**
 * Portable thread export (Markdown + versioned JSON) and validated import.
 *
 * Allows archiving, sharing, or migrating Harness conversations across
 * workspaces without losing turn structure, tool summaries, or cost totals.
 */

import type { SessionState } from '@harness/engine'
import { threadDisplayTitle } from '@harness/contract'

export const THREAD_EXPORT_SCHEMA = 'harness.thread.v1' as const
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024
export const MAX_IMPORT_TURNS = 500
export const MAX_IMPORT_TEXT_LENGTH = 200_000

export interface ExportedToolCall {
  name: string
  status: string
  summary?: string
}

export interface ExportedTurn {
  id: number
  prompt: string
  response: string
  status: string
  /** Absent when the source did not record it, as threads read from the projection do not. */
  createdAt?: number
  completedAt?: number | null
  inputTokens?: number
  outputTokens?: number
  costMicros?: number
  toolCalls: ExportedToolCall[]
}

export interface ExportedThreadBundle {
  schema: typeof THREAD_EXPORT_SCHEMA
  exportedAt: string
  thread: {
    id: number
    title: string
    provider: string
    model: string
    workspacePath?: string
    tags: string[]
    createdAt?: number
    updatedAt?: number
  }
  totals: {
    turns: number
    inputTokens: number
    outputTokens: number
    costMicros: number
  }
  turns: ExportedTurn[]
}

export interface ThreadExportInput {
  id: number
  title: string
  provider: string
  model: string
  workspacePath?: string
  tags?: readonly string[]
  createdAt?: number
  updatedAt?: number
  turns: readonly ExportedTurn[]
}

export interface ThreadImportResult {
  ok: true
  bundle: ExportedThreadBundle
  warnings: string[]
}

export interface ThreadImportError {
  ok: false
  error: string
}

function stripControls(value: string): string {
  // Preserve tabs and newlines; strip NUL and other C0 control characters.
  return value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/gu, '')
}

export function safeExportFilename(title: string, ext: 'md' | 'json'): string {
  const base = stripControls(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64) || 'thread'
  return `${base}.${ext}`
}

export function buildThreadExportBundle(input: ThreadExportInput, now = new Date()): ExportedThreadBundle {
  let inputTokens = 0
  let outputTokens = 0
  let costMicros = 0

  const turns: ExportedTurn[] = input.turns.map((turn, idx) => {
    const inTok = Math.max(0, Math.trunc(turn.inputTokens ?? 0))
    const outTok = Math.max(0, Math.trunc(turn.outputTokens ?? 0))
    const cost = Math.max(0, Math.trunc(turn.costMicros ?? 0))
    inputTokens += inTok
    outputTokens += outTok
    costMicros += cost
    return {
      id: Number.isInteger(turn.id) && turn.id > 0 ? turn.id : idx + 1,
      prompt: stripControls(turn.prompt),
      response: stripControls(turn.response),
      status: stripControls(turn.status || 'completed'),
      ...(turn.createdAt !== undefined ? { createdAt: turn.createdAt } : {}),
      ...(turn.completedAt != null ? { completedAt: turn.completedAt } : {}),
      inputTokens: inTok,
      outputTokens: outTok,
      costMicros: cost,
      toolCalls: (turn.toolCalls ?? []).map(call => ({
        name: stripControls(call.name || 'tool'),
        status: stripControls(call.status || 'completed'),
        ...(call.summary ? { summary: stripControls(call.summary) } : {}),
      })),
    }
  })

  return {
    schema: THREAD_EXPORT_SCHEMA,
    exportedAt: now.toISOString(),
    thread: {
      id: input.id,
      title: stripControls(input.title || 'Untitled thread'),
      provider: stripControls(input.provider || 'unknown'),
      model: stripControls(input.model || ''),
      ...(input.workspacePath ? { workspacePath: stripControls(input.workspacePath) } : {}),
      tags: (input.tags ?? []).map(t => stripControls(t.trim())).filter(Boolean),
      ...(input.createdAt !== undefined ? { createdAt: input.createdAt } : {}),
      ...(input.updatedAt !== undefined ? { updatedAt: input.updatedAt } : {}),
    },
    totals: {
      turns: turns.length,
      inputTokens,
      outputTokens,
      costMicros,
    },
    turns,
  }
}

/** A thread as Harness holds it, ready to save or share. */
export function exportThread(session: SessionState, workspacePath?: string, now?: Date): ExportedThreadBundle {
  return buildThreadExportBundle({
    id: session.id,
    title: threadDisplayTitle(session.navigation?.title, session.turns[0]?.prompt),
    provider: session.driverKind,
    model: session.modelName || session.model,
    workspacePath,
    turns: session.turns.map(turn => ({
      id: turn.id,
      prompt: turn.prompt,
      response: turn.response,
      status: turn.status,
      inputTokens: turn.tokensIn,
      outputTokens: turn.tokensOut,
      costMicros: turn.cost,
      toolCalls: turn.toolCalls.map(call => ({
        name: call.name,
        status: call.ok === null ? 'running' : call.ok ? 'completed' : 'failed',
        ...(call.detail ? { summary: call.detail } : {}),
      })),
    })),
  }, now)
}

export function renderThreadMarkdown(bundle: ExportedThreadBundle): string {
  const lines: string[] = [
    '---',
    `schema: ${bundle.schema}`,
    `title: ${JSON.stringify(bundle.thread.title)}`,
    `provider: ${bundle.thread.provider}`,
    ...(bundle.thread.model ? [`model: ${bundle.thread.model}`] : []),
    ...(bundle.thread.tags.length > 0 ? [`tags: [${bundle.thread.tags.map(t => JSON.stringify(t)).join(', ')}]`] : []),
    `exported_at: ${bundle.exportedAt}`,
    `turns: ${bundle.totals.turns}`,
    `tokens: ${bundle.totals.inputTokens + bundle.totals.outputTokens}`,
    '---',
    '',
    `# ${bundle.thread.title}`,
    '',
  ]

  for (let i = 0; i < bundle.turns.length; i++) {
    const turn = bundle.turns[i]!
    lines.push(`## Turn ${i + 1} (${turn.status})`, '')
    lines.push('### Prompt', '', turn.prompt || '_Empty prompt_', '')
    if (turn.toolCalls.length > 0) {
      lines.push('### Tool Calls', '')
      for (const call of turn.toolCalls) {
        lines.push(`- \`${call.name}\` (${call.status})${call.summary ? `: ${call.summary}` : ''}`)
      }
      lines.push('')
    }
    lines.push('### Response', '', turn.response || '_No response recorded_', '')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

export function validateImportedThreadBundle(raw: unknown): ThreadImportResult | ThreadImportError {
  if (typeof raw === 'string') {
    if (raw.length > MAX_IMPORT_BYTES) {
      return { ok: false, error: `Import payload exceeds ${MAX_IMPORT_BYTES} byte limit.` }
    }
    try {
      raw = JSON.parse(raw)
    }
    catch {
      return { ok: false, error: 'Import payload is not valid JSON.' }
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Import payload must be a JSON object.' }
  }
  const obj = raw as Record<string, unknown>
  if (obj.schema !== THREAD_EXPORT_SCHEMA) {
    return { ok: false, error: `Unsupported thread export schema: ${String(obj.schema ?? 'missing')}.` }
  }
  if (!obj.thread || typeof obj.thread !== 'object' || Array.isArray(obj.thread)) {
    return { ok: false, error: 'Missing thread metadata object.' }
  }
  if (!Array.isArray(obj.turns)) {
    return { ok: false, error: 'Missing turns array.' }
  }

  const warnings: string[] = []
  let rawTurns = obj.turns
  if (rawTurns.length > MAX_IMPORT_TURNS) {
    warnings.push(`Truncated ${rawTurns.length - MAX_IMPORT_TURNS} turns beyond the ${MAX_IMPORT_TURNS} turn limit.`)
    rawTurns = rawTurns.slice(0, MAX_IMPORT_TURNS)
  }

  const threadMeta = obj.thread as Record<string, unknown>
  const parsedTurns: ExportedTurn[] = []
  for (let i = 0; i < rawTurns.length; i++) {
    const entry = rawTurns[i]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `Turn at index ${i} must be an object.` }
    }
    const t = entry as Record<string, unknown>
    let prompt = typeof t.prompt === 'string' ? t.prompt : ''
    let response = typeof t.response === 'string' ? t.response : ''
    if (prompt.length > MAX_IMPORT_TEXT_LENGTH) {
      prompt = prompt.slice(0, MAX_IMPORT_TEXT_LENGTH)
      warnings.push(`Turn ${i + 1} prompt was truncated to ${MAX_IMPORT_TEXT_LENGTH} characters.`)
    }
    if (response.length > MAX_IMPORT_TEXT_LENGTH) {
      response = response.slice(0, MAX_IMPORT_TEXT_LENGTH)
      warnings.push(`Turn ${i + 1} response was truncated to ${MAX_IMPORT_TEXT_LENGTH} characters.`)
    }
    const rawCalls = Array.isArray(t.toolCalls) ? t.toolCalls : []
    const toolCalls: ExportedToolCall[] = rawCalls
      .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object' && !Array.isArray(c)))
      .slice(0, 200)
      .map(c => ({
        name: typeof c.name === 'string' ? c.name : 'tool',
        status: typeof c.status === 'string' ? c.status : 'completed',
        ...(typeof c.summary === 'string' ? { summary: c.summary.slice(0, 2000) } : {}),
      }))

    parsedTurns.push({
      id: typeof t.id === 'number' && Number.isInteger(t.id) && t.id > 0 ? t.id : i + 1,
      prompt,
      response,
      status: typeof t.status === 'string' ? t.status : 'completed',
      createdAt: typeof t.createdAt === 'number' && Number.isFinite(t.createdAt) ? t.createdAt : undefined,
      completedAt: typeof t.completedAt === 'number' && Number.isFinite(t.completedAt) ? t.completedAt : null,
      inputTokens: typeof t.inputTokens === 'number' && Number.isFinite(t.inputTokens) ? Math.max(0, Math.trunc(t.inputTokens)) : 0,
      outputTokens: typeof t.outputTokens === 'number' && Number.isFinite(t.outputTokens) ? Math.max(0, Math.trunc(t.outputTokens)) : 0,
      costMicros: typeof t.costMicros === 'number' && Number.isFinite(t.costMicros) ? Math.max(0, Math.trunc(t.costMicros)) : 0,
      toolCalls,
    })
  }

  const bundle = buildThreadExportBundle({
    id: typeof threadMeta.id === 'number' && Number.isInteger(threadMeta.id) ? threadMeta.id : 0,
    title: typeof threadMeta.title === 'string' ? threadMeta.title : 'Imported thread',
    provider: typeof threadMeta.provider === 'string' ? threadMeta.provider : 'unknown',
    model: typeof threadMeta.model === 'string' ? threadMeta.model : '',
    workspacePath: typeof threadMeta.workspacePath === 'string' ? threadMeta.workspacePath : undefined,
    tags: Array.isArray(threadMeta.tags) ? threadMeta.tags.filter((x): x is string => typeof x === 'string') : [],
    createdAt: typeof threadMeta.createdAt === 'number' && Number.isFinite(threadMeta.createdAt) ? threadMeta.createdAt : undefined,
    updatedAt: typeof threadMeta.updatedAt === 'number' && Number.isFinite(threadMeta.updatedAt) ? threadMeta.updatedAt : undefined,
    turns: parsedTurns,
  })

  return { ok: true, bundle, warnings }
}
