import type { ImportedThreadHistory } from '@harness/contract'
import { threadDisplayTitle } from '@harness/contract'
import type { ProjectHistoryProvider, ProjectHistorySource, RecentHistoryCandidate } from './recent-projects'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { readNativeHistoryLines } from './native-usage'
import { projectHistoryMetadata, scanRecentHistory } from './recent-projects'
import { primaryLinkedCheckout } from './worktree'

type RecordValue = Record<string, unknown>
type HistoryMessage = { role: 'user' | 'assistant', text: string, codexEvent?: boolean }
type ImportedHistory = { provider: ProjectHistoryProvider, id: string, candidate: RecentHistoryCandidate, history: ImportedThreadHistory }
type ProjectHistoryCandidate = RecentHistoryCandidate & { checkoutPath?: string }

const maxFileBytes = 8 * 1024 * 1024
const maxBatchBytes = 48 * 1024 * 1024
const maxStoredBytes = 192 * 1024
const maxThreads = 100
const maxRecords = 20_000

function record(value: unknown): RecordValue | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined
}

function string(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

// Adapted from T3 Code's AgentSessionScanner.ts at 431da7f. See packages/drivers/T3CODE-LICENSE.md.
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return string(content)
  return content.map((value) => {
    const block = record(value)
    return block && ['text', 'input_text', 'output_text'].includes(string(block.type)) ? string(block.text) : ''
  }).filter(Boolean).join('\n')
}

function piActiveBranch(records: RecordValue[]): RecordValue[] {
  const entries = records.filter(row => row.type !== 'session')
  let leaf = entries.at(-1)
  if (typeof leaf?.id !== 'string') return entries
  const byId = new Map(entries.flatMap(row => typeof row.id === 'string' ? [[row.id, row] as const] : []))
  const branch: RecordValue[] = []
  const seen = new Set<RecordValue>()
  while (leaf && !seen.has(leaf)) {
    seen.add(leaf)
    branch.push(leaf)
    leaf = byId.get(string(leaf.parentId))
  }
  return branch.reverse()
}

function visibleMessage(row: RecordValue, provider: ProjectHistoryProvider): HistoryMessage | undefined {
  const payload = record(row.payload)
  if (provider === 'codex' && row.type === 'event_msg' && payload?.type === 'user_message') {
    const text = string(payload.message)
    return text ? { role: 'user', text, codexEvent: true } : undefined
  }
  const message = provider === 'codex' ? payload : record(row.message)
  if (provider === 'codex' && (row.type !== 'response_item' || message?.type !== 'message')) return
  if (provider === 'pi' && row.type !== 'message') return
  if (provider === 'claude' && (row.isSidechain === true || row.isMeta === true || row.isCompactSummary === true
    || message?.model === '<synthetic>')) return
  const role = provider === 'claude' ? row.type : message?.role
  if (role !== 'user' && role !== 'assistant') return
  const text = contentText(message?.content ?? row.message)
  if (!text || (provider === 'claude' && role === 'user'
    && /^(?:<(?:task-notification|local-command-(?:stdout|stderr|caveat)|bash-(?:stdout|stderr))>|\[Request interrupted by user)/u.test(text))) return
  return { role, text }
}

async function readTranscript(candidate: RecentHistoryCandidate, signal: AbortSignal): Promise<ImportedThreadHistory | undefined> {
  if (await realpath(candidate.path) !== candidate.path) return
  const records: RecordValue[] = []
  const read = { incomplete: false }
  let confirmed = false
  for await (const line of readNativeHistoryLines(candidate.path, read, maxFileBytes)) {
    signal.throwIfAborted()
    if (!line.trim()) continue
    const row = record(JSON.parse(line))
    if (!row) continue
    if (!confirmed) {
      const metadata = projectHistoryMetadata(row, candidate.provider)
      if (metadata === null || (metadata && (metadata.id !== candidate.id || metadata.cwd !== candidate.cwd))) return
      confirmed = metadata !== undefined
    }
    records.push(row)
    if (records.length > maxRecords) return
  }
  if (read.incomplete || !confirmed) return

  const messages: HistoryMessage[] = []
  const codexUserText = new Map<string, boolean>()
  let title: string | undefined
  for (const row of candidate.provider === 'pi' ? piActiveBranch(records) : records) {
    if (candidate.provider === 'claude' && row.type === 'custom-title') title = string(row.customTitle).slice(0, 100) || undefined
    const message = visibleMessage(row, candidate.provider)
    if (!message) continue
    if (candidate.provider === 'codex') {
      if (message.role === 'assistant') codexUserText.clear()
      else {
        const fromEvent = Boolean(message.codexEvent)
        const previous = codexUserText.get(message.text)
        if (previous !== undefined && previous !== fromEvent) continue
        codexUserText.set(message.text, fromEvent)
      }
    }
    messages.push(message)
  }

  const turns: ImportedThreadHistory['turns'] = []
  for (const { role, text } of messages) {
    const last = turns.at(-1)
    if (role === 'assistant') {
      if (last) last.response = last.response ? last.response + '\n\n' + text : text
    }
    else turns.push({ prompt: text, response: '' })
  }
  if (!turns.length || !turns.some(turn => turn.response)) return
  const heading = threadDisplayTitle(title, turns[0]?.prompt)
  // Keep the opening request and latest exchanges within the event budget.
  // The header and the omission count are included separately from the turns.
  const history: ImportedThreadHistory = { turns: [], title: heading, lastActivityAt: candidate.lastActiveAt }
  let available = maxStoredBytes - Buffer.byteLength(JSON.stringify(history)) - 64
  const retained = new Set<number>()
  function retain(index: number): void {
    const turn = turns[index]
    if (!turn || retained.has(index)) return
    const size = Buffer.byteLength(JSON.stringify(turn)) + 1
    if (size > available) return
    available -= size
    retained.add(index)
  }
  retain(0)
  for (let index = turns.length - 1; index >= 0 && retained.size < 100; index--)
    retain(index)
  history.turns = turns.filter((_, index) => retained.has(index))
  if (!history.turns.length) return
  if (history.turns.length < turns.length) history.omittedTurns = turns.length - history.turns.length
  return history
}

export async function scanProjectThreadImport(sources: ProjectHistorySource[], project: string, signal: AbortSignal) {
  const deadline = performance.now() + 8_000
  const scan = { incomplete: false }
  const candidates: ProjectHistoryCandidate[] = []
  const checkoutMatches = new Map<string, string | null>()
  await scanRecentHistory(sources, Date.now(), deadline, scan, async (candidate) => {
    if (!candidate.id || !isAbsolute(candidate.cwd)) return
    let checkout = checkoutMatches.get(candidate.cwd)
    if (checkout === undefined) {
      const canonical = await realpath(candidate.cwd).catch(() => null)
      checkout = canonical === project ? canonical : null
      if (canonical && !checkout && (await lstat(join(canonical, '.git')).catch(() => null))?.isFile()
        && await primaryLinkedCheckout(canonical, Math.max(1, Math.min(600, deadline - performance.now()))) === project)
        checkout = canonical
      checkoutMatches.set(candidate.cwd, checkout)
    }
    if (checkout) candidates.push({ ...candidate, ...(checkout !== project && { checkoutPath: checkout }) })
  }, signal)
  signal.throwIfAborted()

  const threads = new Map<string, ImportedHistory>()
  let bytes = 0
  let skipped = 0
  for (const candidate of candidates.sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.size - a.size)) {
    signal.throwIfAborted()
    if (threads.size >= maxThreads || performance.now() >= deadline) {
      scan.incomplete = true
      break
    }
    const id = candidate.id!
    const key = candidate.provider + ':' + id
    if (threads.has(key)) continue
    if (candidate.size > maxFileBytes || bytes + candidate.size > maxBatchBytes) {
      skipped++
      continue
    }
    bytes += candidate.size
    const history = await readTranscript(candidate, signal).catch(() => undefined)
    if (history) threads.set(key, {
      provider: candidate.provider, id, candidate,
      history: { ...history, ...(candidate.checkoutPath && { checkoutPath: candidate.checkoutPath }) },
    })
    else skipped++
  }
  signal.throwIfAborted()
  return { threads: [...threads.values()], skipped, incomplete: scan.incomplete }
}
