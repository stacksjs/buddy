/**
 * Cross-environment thread search, PR-triggered thread settlement, composer
 * slash commands/skills, provider media capability checks, URL elicitation
 * validation, and multi-provider context window / overflow compaction helpers.
 */

import type { DriverKind } from '@harness/contract'

export interface EnvironmentThreadCandidate {
  environmentId: string
  environmentName: string
  sessionId: number
  title: string
  score: number
  updatedAt: number
  exactPrMatch?: boolean
}

/**
 * Merge thread search hits across linked environments while preserving exact
 * PR match priority, score ordering, and recency tie-breaking.
 */
export function mergeEnvironmentSearchResults(
  lists: readonly (readonly EnvironmentThreadCandidate[])[],
  limit = 20,
): EnvironmentThreadCandidate[] {
  const seen = new Set<string>()
  const merged: EnvironmentThreadCandidate[] = []
  for (const list of lists) {
    for (const item of list) {
      const key = `${item.environmentId}:${item.sessionId}`
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
  }
  return merged
    .sort((a, b) => {
      if (Boolean(a.exactPrMatch) !== Boolean(b.exactPrMatch)) return a.exactPrMatch ? -1 : 1
      if (b.score !== a.score) return b.score - a.score
      return b.updatedAt - a.updatedAt
    })
    .slice(0, limit)
}

export interface PrSettleRule {
  settleOnMerged: boolean
  settleOnClosed: boolean
  gracePeriodMs: number
}

export interface PrLinkedThreadState {
  sessionId: number
  prState: 'open' | 'merged' | 'closed'
  prSettledAtMs: number | null
  activeTurn: boolean
  dirtyWorktree: boolean
}

/** Determine which PR-linked threads should settle automatically. */
export function evaluatePrSettleRules(
  threads: readonly PrLinkedThreadState[],
  rule: PrSettleRule,
  nowMs = Date.now(),
): { sessionId: number, reason: 'pr-merged' | 'pr-closed' }[] {
  const out: { sessionId: number, reason: 'pr-merged' | 'pr-closed' }[] = []
  for (const thread of threads) {
    if (thread.activeTurn || thread.dirtyWorktree || thread.prSettledAtMs === null) continue
    if (nowMs - thread.prSettledAtMs < Math.max(0, rule.gracePeriodMs)) continue
    if (thread.prState === 'merged' && rule.settleOnMerged)
      out.push({ sessionId: thread.sessionId, reason: 'pr-merged' })
    else if (thread.prState === 'closed' && rule.settleOnClosed)
      out.push({ sessionId: thread.sessionId, reason: 'pr-closed' })
  }
  return out
}

export interface ComposerSlashCommand {
  name: string
  description: string
  source: 'built-in' | 'skill'
  usage?: string
}

export const BUILT_IN_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [
  { name: 'compact', description: 'Compact the current provider conversation context', source: 'built-in', usage: '/compact [instructions]' },
  { name: 'clear', description: 'Start a fresh provider conversation in this thread', source: 'built-in' },
  { name: 'diff', description: 'Open the Changes diff view for the active workspace', source: 'built-in' },
  { name: 'fork', description: 'Fork this thread from the latest completed response', source: 'built-in' },
  { name: 'model', description: 'Switch the model or reasoning effort for the next turn', source: 'built-in' },
  { name: 'pr', description: 'Create or inspect the linked pull request for this branch', source: 'built-in' },
  { name: 'review', description: 'Ask the agent to review current workspace changes', source: 'built-in' },
]

export function filterComposerCommands(
  query: string,
  skills: readonly { name: string, description: string }[] = [],
): ComposerSlashCommand[] {
  const needle = query.trim().replace(/^\/+/, '').toLowerCase()
  const all: ComposerSlashCommand[] = [
    ...BUILT_IN_SLASH_COMMANDS,
    ...skills.map(skill => ({ name: skill.name, description: skill.description, source: 'skill' as const })),
  ]
  if (!needle) return all
  return all
    .filter(item => item.name.toLowerCase().includes(needle) || item.description.toLowerCase().includes(needle))
    .sort((a, b) => {
      const aStarts = a.name.toLowerCase().startsWith(needle) ? 0 : 1
      const bStarts = b.name.toLowerCase().startsWith(needle) ? 0 : 1
      return aStarts - bStarts || a.name.localeCompare(b.name)
    })
}

export interface ProviderMediaCapabilities {
  maxImageBytes: number
  maxFileBytes: number
  acceptedImageTypes: readonly string[]
  supportsPdf: boolean
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

export function providerMediaCapabilities(kind: DriverKind): ProviderMediaCapabilities {
  if (kind === 'claude' || kind === 'antigravity') {
    return { maxImageBytes: 20 * 1024 * 1024, maxFileBytes: 32 * 1024 * 1024, acceptedImageTypes: IMAGE_TYPES, supportsPdf: true }
  }
  if (kind === 'codex' || kind === 'copilot' || kind === 'cursor' || kind === 'kiro' || kind === 'pi') {
    return { maxImageBytes: 10 * 1024 * 1024, maxFileBytes: 16 * 1024 * 1024, acceptedImageTypes: IMAGE_TYPES, supportsPdf: false }
  }
  return { maxImageBytes: 5 * 1024 * 1024, maxFileBytes: 10 * 1024 * 1024, acceptedImageTypes: ['image/png', 'image/jpeg', 'image/webp'], supportsPdf: false }
}

export function validateProviderAttachment(
  kind: DriverKind,
  file: { mimeType: string, bytes: number },
): { ok: true } | { ok: false, reason: string } {
  const caps = providerMediaCapabilities(kind)
  if (file.bytes <= 0) return { ok: false, reason: 'Attachment is empty.' }
  if (file.mimeType.startsWith('image/')) {
    if (!caps.acceptedImageTypes.includes(file.mimeType))
      return { ok: false, reason: `Provider ${kind} does not accept ${file.mimeType} images.` }
    if (file.bytes > caps.maxImageBytes)
      return { ok: false, reason: `Image exceeds the ${Math.round(caps.maxImageBytes / 1024 / 1024)} MB limit for ${kind}.` }
    return { ok: true }
  }
  if (file.mimeType === 'application/pdf' && !caps.supportsPdf) {
    return { ok: false, reason: `Provider ${kind} does not accept inline PDF attachments.` }
  }
  if (file.bytes > caps.maxFileBytes) {
    return { ok: false, reason: `File exceeds the ${Math.round(caps.maxFileBytes / 1024 / 1024)} MB limit for ${kind}.` }
  }
  return { ok: true }
}

/** Validate a URL elicitation target before prompting the user for consent. */
export function validateUrlElicitation(rawUrl: string): {
  allowed: true
  href: string
  host: string
} | { allowed: false, reason: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    return { allowed: false, reason: 'Invalid URL.' }
  }
  if (parsed.protocol !== 'https:')
    return { allowed: false, reason: 'URL elicitation requires HTTPS.' }
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local'))
    return { allowed: false, reason: 'Loopback and local hostnames are disallowed in URL elicitation.' }
  return { allowed: true, href: parsed.toString(), host }
}

/** Default context window sizes (tokens) across supported providers and models. */
export function contextWindowTokensFor(kind: DriverKind, model?: string): number {
  const id = (model ?? '').toLowerCase()
  if (id.includes('gemini-2.5') || kind === 'antigravity') return 1_000_000
  if (id.includes('claude-opus-4') || id.includes('claude-sonnet-4') || kind === 'claude') return 200_000
  if (id.includes('gpt-5') || id.includes('o3') || kind === 'codex') return 200_000
  if (kind === 'kiro' || kind === 'pi' || kind === 'copilot') return 200_000
  return 128_000
}

const OVERFLOW_PATTERN = /context[_ ]?(?:length|window)|maximum context|too many tokens|prompt is too long|token limit exceeded/i

/** Decide whether a provider error warrants automatic overflow compaction + retry. */
export function shouldAutoCompactOnOverflow(errorMessage: string, priorCompactionAttempts: number): boolean {
  if (priorCompactionAttempts >= 1) return false
  return OVERFLOW_PATTERN.test(errorMessage)
}
