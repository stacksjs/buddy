/**
 * Structured Pull Request Review Guides.
 *
 * Adapted conceptually from T3 Code's pullRequestReviewGuide.ts and ReviewService.ts.
 * Organizes a diff or PR into ordered review stops with risk/contract/accessibility
 * attention callouts, line-anchored excerpts, file notes, and review questions.
 */

import type { Database } from 'bun:sqlite'
import { isTestChangedFile } from './browser-diff'
import { parseWorkspacePatch } from './diff-patch'

export const REVIEW_ATTENTION_KINDS = [
  'tradeoff',
  'contract',
  'product',
  'risk',
  'accessibility',
] as const

export type ReviewAttentionKind = typeof REVIEW_ATTENTION_KINDS[number]

export interface PullRequestReviewGuideAttention {
  kind: ReviewAttentionKind
  note: string
}

export interface PullRequestReviewGuideExcerpt {
  path: string
  side: 'new' | 'old'
  start: number
  end: number
  caption: string
}

export interface PullRequestReviewGuideNote {
  path: string
  line: number
  title: string
  body: string
}

export interface PullRequestReviewGuideStop {
  title: string
  summary: string
  attention: PullRequestReviewGuideAttention | null
  excerpts: PullRequestReviewGuideExcerpt[]
  files: Array<{ path: string, note?: string }>
  notes: PullRequestReviewGuideNote[]
  questions: string[]
}

export interface PullRequestReviewGuide {
  id: string
  key: string
  title: string
  overview: string
  generatedAt: number
  stops: PullRequestReviewGuideStop[]
}

const SECURITY_OR_MIGRATION_RE = /(auth|security|policy|secret|token|crypto|permission|migration|schema\.sql|\.sql$)/iu
const CONTRACT_OR_API_RE = /(contract|types\.ts|routes|http\.ts|api\/|openapi|schema)/iu
const UI_OR_A11Y_RE = /(\.stx$|\.tsx$|\.jsx$|\.vue$|\.css$|views\/|components\/)/iu
const DOCS_OR_CONFIG_RE = /(^docs\/|\.md$|package\.json$|tsconfig|bunfig|\.ya?ml$)/iu

function classifyStopBucket(path: string): {
  bucket: string
  title: string
  order: number
  attention: PullRequestReviewGuideAttention | null
} {
  if (isTestChangedFile(path)) {
    return {
      bucket: 'tests',
      title: 'Automated test coverage',
      order: 5,
      attention: null,
    }
  }
  if (SECURITY_OR_MIGRATION_RE.test(path)) {
    return {
      bucket: 'security-data',
      title: 'Security, policy, and schema changes',
      order: 1,
      attention: {
        kind: 'risk',
        note: 'Verify credential handling, authorization boundaries, and backwards compatibility.',
      },
    }
  }
  if (CONTRACT_OR_API_RE.test(path)) {
    return {
      bucket: 'contracts',
      title: 'Contracts, schemas, and HTTP endpoints',
      order: 2,
      attention: {
        kind: 'contract',
        note: 'Confirm wire payload shapes, validation errors, and existing client compatibility.',
      },
    }
  }
  if (UI_OR_A11Y_RE.test(path)) {
    return {
      bucket: 'ui',
      title: 'UI templates and interactive controls',
      order: 3,
      attention: {
        kind: 'accessibility',
        note: 'Check keyboard focus order, ARIA labels, dark/light contrast, and narrow viewports.',
      },
    }
  }
  if (DOCS_OR_CONFIG_RE.test(path)) {
    return {
      bucket: 'docs-config',
      title: 'Documentation and configuration',
      order: 6,
      attention: null,
    }
  }
  return {
    bucket: 'core',
    title: 'Core implementation changes',
    order: 4,
    attention: {
      kind: 'tradeoff',
      note: 'Review control flow, edge-case error handling, and resource bounds.',
    },
  }
}

/**
 * Deterministically synthesize a structured review guide from a unified git diff
 * so every branch or PR immediately has a walkthrough even before an LLM enriches it.
 */
export function buildReviewGuideFromPatch(input: {
  key: string
  title: string
  patch: string
  now?: number
}): PullRequestReviewGuide {
  const key = input.key.trim() || 'workspace'
  const title = input.title.trim() || 'Workspace Review Guide'
  const hunksByFile = parseWorkspacePatch(input.patch)
  const buckets = new Map<string, {
    title: string
    order: number
    attention: PullRequestReviewGuideAttention | null
    files: Array<{ path: string, note?: string }>
    excerpts: PullRequestReviewGuideExcerpt[]
    notes: PullRequestReviewGuideNote[]
    questions: string[]
  }>()

  let totalAdditions = 0
  let totalDeletions = 0

  for (const [path, hunks] of hunksByFile.entries()) {
    let additions = 0
    let deletions = 0
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'addition') additions += 1
        else if (line.kind === 'deletion') deletions += 1
      }
    }
    totalAdditions += additions
    totalDeletions += deletions

    const meta = classifyStopBucket(path)
    let group = buckets.get(meta.bucket)
    if (!group) {
      group = {
        title: meta.title,
        order: meta.order,
        attention: meta.attention,
        files: [],
        excerpts: [],
        notes: [],
        questions: [],
      }
      buckets.set(meta.bucket, group)
    }

    group.files.push({
      path,
      note: `+${additions} / -${deletions} across ${hunks.length} ${hunks.length === 1 ? 'hunk' : 'hunks'}`,
    })

    const primaryHunk = hunks[0]
    if (primaryHunk && group.excerpts.length < 4) {
      const start = Math.max(1, primaryHunk.afterStart)
      const end = Math.max(start, start + Math.max(1, primaryHunk.afterCount) - 1)
      group.excerpts.push({
        path,
        side: 'new',
        start,
        end,
        caption: `${path} (${primaryHunk.header.slice(0, 80)})`,
      })
    }

    if (additions + deletions >= 120 && group.notes.length < 4) {
      group.notes.push({
        path,
        line: Math.max(1, primaryHunk?.afterStart ?? 1),
        title: 'Large diff section',
        body: `${path} changes ${additions + deletions} lines; verify responsibilities stay cohesive.`,
      })
    }
  }

  const ordered = [...buckets.values()].sort((a, b) => a.order - b.order)
  const stops: PullRequestReviewGuideStop[] = ordered.map((group) => {
    const questions = [...group.questions]
    if (group.attention?.kind === 'risk') {
      questions.push('Are all untrusted inputs validated and secrets redacted from logs and HTTP responses?')
    }
    else if (group.attention?.kind === 'contract') {
      questions.push('Do existing callers handle any added or changed fields cleanly?')
    }
    else if (group.attention?.kind === 'accessibility') {
      questions.push('Are interactive controls reachable via keyboard with clear focus indicators?')
    }

    return {
      title: group.title,
      summary: `${group.files.length} ${group.files.length === 1 ? 'file' : 'files'} grouped for focused review.`,
      attention: group.attention,
      excerpts: group.excerpts,
      files: group.files,
      notes: group.notes,
      questions,
    }
  })

  return {
    id: crypto.randomUUID(),
    key,
    title,
    overview: `${hunksByFile.size} changed ${hunksByFile.size === 1 ? 'file' : 'files'} (+${totalAdditions} / -${totalDeletions}) organized into ${stops.length} review ${stops.length === 1 ? 'stop' : 'stops'}.`,
    generatedAt: input.now ?? Date.now(),
    stops,
  }
}

export class ReviewGuideStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_review_guides (
        guide_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `)
  }

  get(key: string): PullRequestReviewGuide | null {
    const row = this.db.query<{ payload: string }, [string]>(
      'SELECT payload FROM harness_review_guides WHERE guide_key = ?',
    ).get(key.trim())
    if (!row) return null
    try {
      return JSON.parse(row.payload) as PullRequestReviewGuide
    }
    catch {
      return null
    }
  }

  save(guide: PullRequestReviewGuide): PullRequestReviewGuide {
    const key = guide.key.trim()
    if (!key) throw new Error('Review guide key is required.')
    this.db.query(`
      INSERT INTO harness_review_guides (guide_key, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(guide_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(key, JSON.stringify(guide), Date.now())
    return guide
  }

  remove(key: string): boolean {
    return this.db.query('DELETE FROM harness_review_guides WHERE guide_key = ?').run(key.trim()).changes === 1
  }
}
