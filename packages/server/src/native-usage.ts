import { constants } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { constants as zlibConstants, createZstdDecompress } from 'node:zlib'

export type HistoryProvider = 'claude' | 'codex'

export interface NativeUsageRecord {
  session: string
  turn?: string
  identity?: string
  accounting?: 'request' | 'snapshot'
  model: string
  cwd?: string
  at: number
  input: number
  output: number
  cost: number
  cacheRead: number
  cacheWrite: number
}

export interface NativeUsageSnapshot {
  records: NativeUsageRecord[]
  incomplete: boolean
}

export interface NativeUsageFeed extends NativeUsageSnapshot {
  provider: HistoryProvider
  profiles: number[]
}

const MAX_LINE = 4 * 1024 * 1024

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length <= 256 ? value : ''
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function timestamp(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : NaN
}

/** Adapted from T3 Code claudeUsage.ts at 431da7f. See packages/drivers/T3CODE-LICENSE.md. */
function claudeRecord(row: Record<string, unknown>): NativeUsageRecord | undefined {
  const message = object(row.message)
  const usage = object(message?.usage)
  const model = text(message?.model)
  const session = text(row.sessionId)
  const at = timestamp(row.timestamp)
  if (row.type !== 'assistant' || !usage || !model || model === '<synthetic>' || !session || !Number.isFinite(at)) return
  const cacheRead = count(usage.cache_read_input_tokens)
  const cacheWrite = count(usage.cache_creation_input_tokens)
  const input = count(usage.input_tokens) + cacheRead + cacheWrite
  const output = count(usage.output_tokens)
  const cost = typeof row.costUSD === 'number' ? count(Math.round(row.costUSD * 1_000_000)) : 0
  if (!input && !output && !cost) return
  const messageId = text(message?.id)
  const requestId = text(row.requestId)
  return { session, model, at, input, output, cost, cacheRead, cacheWrite,
    ...(text(row.cwd) && { cwd: text(row.cwd) }),
    ...((messageId || requestId) && { identity: JSON.stringify(['claude', messageId, requestId]) }),
    ...(text(row.uuid) && { turn: text(row.uuid) }),
  }
}

function codexCounters(value: unknown) {
  const usage = object(value)
  if (!usage || typeof usage.input_tokens !== 'number' || typeof usage.output_tokens !== 'number') return
  if (![usage.input_tokens, usage.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) return
  const cacheRead = Math.min(usage.input_tokens, count(usage.cached_input_tokens))
  const cacheWrite = Math.min(usage.input_tokens - cacheRead, count(usage.cache_write_input_tokens))
  return { input: usage.input_tokens, output: usage.output_tokens, cacheRead, cacheWrite }
}

/** Adapted from T3 Code codexUsage.ts at 431da7f. See packages/drivers/T3CODE-LICENSE.md. */
function codexRecords() {
  let session = ''
  let model = ''
  let cwd = ''
  let turn = ''
  let previous: ReturnType<typeof codexCounters>
  let lastSnapshot = ''
  let copiedUntil: number | undefined
  let requestLedger = false
  let requestTurn = ''
  return (row: Record<string, unknown>): NativeUsageRecord | undefined => {
    const payload = object(row.payload)
    if (!payload) return
    const at = timestamp(row.timestamp)
    if (row.type === 'session_meta') {
      if (!session) {
        session = text(payload.id ?? payload.session_id)
        cwd = text(payload.cwd)
        const spawn = object(object(object(payload.source)?.subagent)?.thread_spawn)
        if ((text(payload.forked_from_id) || text(spawn?.parent_thread_id)) && Number.isFinite(at)) copiedUntil = at
      }
      return
    }
    if (row.type === 'turn_context') {
      const nextTurn = text(payload.turn_id)
      if (!nextTurn || nextTurn !== turn) requestLedger = false
      model = text(payload.model) || model
      turn = nextTurn
      return
    }
    if (!session || !model || !Number.isFinite(at)) return

    const isUsage = row.type === 'token_usage_record' || (row.type === 'event_msg' && payload.type === 'token_count')
    if (!isUsage) return
    const copied = copiedUntil !== undefined && at - copiedUntil < 1000
    copiedUntil = copied ? at : undefined

    if (row.type === 'token_usage_record') {
      const usage = codexCounters(payload.usage)
      const response = text(payload.response_id)
      if (!usage || !response || copied) return
      requestLedger = true
      requestTurn = turn
      return { session, model, at, ...usage, cost: 0, ...(turn && { turn }), ...(cwd && { cwd }),
        accounting: 'request', identity: JSON.stringify(['codex', session, response]),
      }
    }
    const info = object(payload.info)
    const last = codexCounters(info?.last_token_usage)
    const cumulative = codexCounters(info?.total_token_usage)
    const before = previous
    if (cumulative) previous = cumulative
    if (!last || (!last.input && !last.output) || copied || (requestLedger && requestTurn === turn)) return
    if (cumulative && before && cumulative.input === before.input && cumulative.output === before.output) return
    const signature = JSON.stringify([turn, at, last, cumulative])
    if (signature === lastSnapshot) return
    lastSnapshot = signature
    return { session, model, at, ...last, cost: 0, ...(turn && { turn }), ...(cwd && { cwd }),
      accounting: 'snapshot', identity: JSON.stringify(['codex', session, signature]),
    }
  }
}

interface HistoryFileWalker {
  incomplete: boolean
}

async function* files(root: string, walker: HistoryFileWalker, depth = 0): AsyncGenerator<string> {
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') walker.incomplete = true
    return
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isDirectory() && depth < 4) yield* files(path, walker, depth + 1)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path
  }
}

export async function* readNativeHistoryLines(path: string, walker: HistoryFileWalker, maxBytes = Infinity): AsyncGenerator<string> {
  // The final component must still be a regular file when opened. Native
  // transcripts are untrusted input and can change while a scan is running.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size === 0) return
    const compressed = path.endsWith('.jsonl.zst')
    // Limit compressed input as well as decoded output. Metadata scans can
    // stop after the first record without decompressing the remaining file.
    const size = Math.min(stat.size, compressed ? maxBytes + 64 * 1024 : maxBytes)
    const source = file.createReadStream({ autoClose: false, end: size - 1 })
    const inflate = compressed ? createZstdDecompress({ params: { [zlibConstants.ZSTD_d_windowLogMax]: 23 } }) : undefined
    if (inflate) source.on('error', error => inflate.destroy(error)).pipe(inflate)
    const decoder = new StringDecoder('utf8')
    let line = ''
    let skipping = false
    let remaining = maxBytes
    let truncated = size < stat.size
    try {
      for await (const chunk of inflate ?? source) {
        const overLimit = chunk.length > remaining
        const parts = decoder.write(overLimit ? chunk.subarray(0, remaining) : chunk).split('\n')
        remaining -= Math.min(chunk.length, remaining)
        for (let i = 0; i < parts.length; i++) {
          if (!skipping) {
            line += parts[i]
            if (line.length > MAX_LINE) {
              walker.incomplete = true
              skipping = true
              line = ''
            }
          }
          if (i < parts.length - 1) {
            if (!skipping) yield line
            line = ''
            skipping = false
          }
        }
        if (overLimit) {
          truncated = true
          break
        }
      }
      if (truncated) walker.incomplete = true
      else if (!skipping && line) yield line + decoder.end()
    }
    finally {
      source.destroy()
      inflate?.destroy()
    }
  }
  finally { await file.close() }
}

function mergeRecord(records: Map<string, NativeUsageRecord>, record: NativeUsageRecord): void {
  const key = record.identity ?? JSON.stringify([record.session, record.turn, record.model, record.at, record.input, record.output, record.cost])
  const previous = records.get(key)
  // Claude may write more than one content block for the same response.
  if (!previous) records.set(key, record)
  else records.set(key, {
    ...(record.output >= previous.output ? record : previous), cost: Math.max(record.cost, previous.cost),
  })
}

export async function scanNativeUsage(provider: HistoryProvider, home: string, since: number): Promise<NativeUsageSnapshot> {
  const walker: HistoryFileWalker = { incomplete: false }
  const records = new Map<string, NativeUsageRecord>()
  const roots = provider === 'codex' ? ['sessions', 'archived_sessions'] : ['projects']
  for (const name of roots) {
    const root = join(home, name)
    // A CLI history home may be intentionally symlinked. Descendants never
    // grant access to a different directory tree.
    try {
      if (await realpath(root) !== root) continue
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') walker.incomplete = true
      continue
    }
    for await (const path of files(root, walker)) {
      const parse = provider === 'codex' ? codexRecords() : claudeRecord
      try {
        if (await realpath(path) !== path) continue
        for await (const line of readNativeHistoryLines(path, walker)) {
          if (!line.trim()) continue
          let row
          try { row = object(JSON.parse(line)) }
          catch { walker.incomplete = true; continue }
          const record = row && parse(row)
          if (record && record.at >= since) mergeRecord(records, record)
        }
      }
      catch { walker.incomplete = true }
    }
  }
  const samples = [...records.values()]
  const workspaces = new Map<string, string>()
  for (const sample of samples) {
    const cwd = sample.cwd
    if (!cwd || !isAbsolute(cwd)) continue
    let canonical = workspaces.get(cwd)
    if (!canonical) {
      canonical = await realpath(cwd).catch(() => cwd)
      workspaces.set(cwd, canonical)
    }
    sample.cwd = canonical
  }
  const ledgerTurn = (record: NativeUsageRecord) => JSON.stringify([record.session, record.turn])
  const recordedTurns = new Set(samples.filter(record => record.accounting === 'request' && record.turn).map(ledgerTurn))
  return {
    records: samples.filter(record => record.accounting !== 'snapshot' || !record.turn || !recordedTurns.has(ledgerTurn(record))),
    incomplete: walker.incomplete,
  }
}

export class NativeUsageHistory {
  private readonly scans = new Map<string, { at: number, pending: boolean, snapshot: Promise<NativeUsageSnapshot> }>()

  async read(provider: HistoryProvider, home: string, now: number, refresh = false): Promise<NativeUsageSnapshot> {
    let directory: string
    try { directory = await realpath(home) }
    catch (error) {
      return { records: [], incomplete: (error as NodeJS.ErrnoException).code !== 'ENOENT' }
    }
    const key = JSON.stringify([provider, directory])
    for (const [path, entry] of this.scans) {
      if (!entry.pending && now - entry.at >= 30_000) this.scans.delete(path)
    }
    const cached = this.scans.get(key)
    if (cached && (!refresh || cached.pending)) return cached.snapshot
    const entry = { at: now, pending: true, snapshot: scanNativeUsage(provider, directory, now - 92 * 86_400_000) }
    this.scans.set(key, entry)
    return entry.snapshot.finally(() => { entry.pending = false })
  }
}
