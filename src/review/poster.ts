import type { ReviewFinding, ReviewResult } from './findings'
import type { ReviewState } from './marker'
import { redact } from '../ai/redact'
import { fingerprint } from './findings'
import { serializeReviewState } from './marker'

/** Emoji per severity, matching the dashboard's visual language. */
const SEVERITY_BADGE: Record<ReviewFinding['severity'], string> = {
  critical: '🔴 critical',
  major: '🟠 major',
  minor: '🟡 minor',
  nit: '⚪ nit',
}

/** An inline comment ready for the review API. */
export interface InlineComment {
  path: string
  line: number
  side: 'RIGHT'
  body: string
}

/** A complete review, ready to post. */
export interface PreparedReview {
  /** Summary comment body, including the state marker */
  body: string
  comments: InlineComment[]
  /** `REQUEST_CHANGES` only when configured and warranted */
  event: 'COMMENT' | 'REQUEST_CHANGES'
  /**
   * State this review established, for the caller to persist onto the pull
   * request. The copy inside `body` is an audit trail of what this particular
   * review saw; only the copy on `pr.body` is ever read back.
   */
  state: Omit<ReviewState, 'schemaVersion'>
}

/**
 * Render one finding as an inline comment.
 *
 * A suggestion is emitted as a GitHub suggestion block so a maintainer can
 * commit it from the review thread; findings without a mechanical fix render
 * as prose only, since a half-right suggestion costs more to undo than to
 * write by hand.
 *
 * On a platform whose `reviewSuggestions` capability is false the block
 * renders as a plain code fence instead: Bitbucket shows a literal
 * suggestion fence as noise, and the one-click apply it promises does not
 * exist there.
 *
 * @param finding - Finding to render
 * @param options - Whether the platform renders suggestion blocks (default: it does)
 */
export function renderFinding(finding: ReviewFinding, options?: { suggestions?: boolean }): string {
  const source = finding.tool ? ` \`[${finding.tool}]\`` : ''
  let body = `**${SEVERITY_BADGE[finding.severity]}** · \`${finding.category}\`${source}\n\n${redact(finding.message)}`

  if (typeof finding.suggestion === 'string' && finding.suggestion.length > 0) {
    const cleanSuggestion = finding.suggestion.replace(/\r?\n$/, '')
    // Use a fence strictly longer than any backtick run inside the suggestion
    // so suggestions containing triple backticks (e.g. Markdown or JSDoc)
    // cannot prematurely close the suggestion block.
    let longestRun = 0
    for (const match of cleanSuggestion.matchAll(/`+/g)) {
      if (match[0].length > longestRun)
        longestRun = match[0].length
    }
    const fence = '`'.repeat(Math.max(3, longestRun + 1))
    body += options?.suggestions === false
      ? `\n\nSuggested replacement:\n\n${fence}\n${cleanSuggestion}\n${fence}`
      : `\n\n${fence}suggestion\n${cleanSuggestion}\n${fence}`
  }

  return body
}

/**
 * Build the summary comment and inline comments for a review.
 *
 * @param result - Review output
 * @param options - Head SHA to record and gating behaviour
 * @returns A review ready to hand to the provider
 */
export function prepareReview(
  result: ReviewResult,
  options: {
    headSha: string
    /** Severity at which to request changes rather than comment */
    requestChangesOn?: 'never' | 'critical'
    /** Fingerprints already reported, carried forward into the new state */
    seenFingerprints?: string[]
    /** Whether the platform renders suggestion blocks (default: it does) */
    suggestions?: boolean
  },
): PreparedReview {
  const comments: InlineComment[] = result.findings.map(finding => ({
    path: finding.path,
    line: finding.line,
    side: 'RIGHT' as const,
    body: renderFinding(finding, { suggestions: options.suggestions !== false }),
  }))

  const counts = countBySeverity(result.findings)
  const hasCritical = counts.critical > 0

  // Cap retained fingerprints so long-lived PRs cannot push `pr.body` past
  // GitHub's 65,536-character limit.
  const MAX_STORED_FINGERPRINTS = 200
  const fingerprints = [
    ...new Set([...(options.seenFingerprints ?? []), ...result.findings.map(fingerprint)]),
  ].slice(-MAX_STORED_FINGERPRINTS)

  return {
    body: renderSummary(result, counts, options.headSha, fingerprints),
    comments,
    event: options.requestChangesOn === 'critical' && hasCritical ? 'REQUEST_CHANGES' : 'COMMENT',
    state: {
      reviewedSha: options.headSha,
      fingerprints,
      reviewedAt: new Date().toISOString(),
    },
  }
}

function renderSummary(
  result: ReviewResult,
  counts: Record<ReviewFinding['severity'], number>,
  headSha: string,
  fingerprints: string[],
): string {
  let body = `## 🔍 Review\n\n${result.summary ? redact(result.summary) : '_No summary produced._'}\n\n`

  const total = result.findings.length
  const effort = Number.isFinite(result.effort) ? Math.min(5, Math.max(0, Math.round(result.effort))) : 3
  const effortBar = '●'.repeat(effort) + '○'.repeat(5 - effort)
  body += `**Review effort:** ${effortBar} (${effort}/5)\n\n`

  if (total === 0) {
    body += '**Findings:** none.\n\n'
  }
  else {
    const parts = (Object.keys(SEVERITY_BADGE) as ReviewFinding['severity'][])
      .filter(severity => counts[severity] > 0)
      .map(severity => `${counts[severity]} ${severity}`)
    body += `**Findings:** ${total} (${parts.join(', ')}) — see the inline comments.\n\n`
  }

  if (result.walkthrough.length > 0) {
    body += '<details><summary>Walkthrough</summary>\n\n| File | Change |\n|---|---|\n'
    for (const entry of result.walkthrough)
      body += `| \`${escapeCell(entry.path)}\` | ${escapeCell(entry.description)} |\n`
    body += '\n</details>\n\n'
  }

  if (result.omittedFiles.length > 0) {
    // Silent truncation reads as "reviewed everything" when it did not.
    body += `<details><summary>${result.omittedFiles.length} file(s) not reviewed</summary>\n\n`
    body += `${result.omittedFiles.map(path => `- \`${escapeCell(path)}\``).join('\n')}\n\n</details>\n\n`
  }

  body += '---\n\nReply to any comment to discuss it, or comment `@buddy pause` to stop reviewing this PR.\n'
  body += serializeReviewState({
    reviewedSha: headSha,
    fingerprints,
    reviewedAt: new Date().toISOString(),
  })

  return body
}

function countBySeverity(findings: ReviewFinding[]): Record<ReviewFinding['severity'], number> {
  const counts = { critical: 0, major: 0, minor: 0, nit: 0 }
  for (const finding of findings) {
    if (Object.hasOwn(counts, finding.severity))
      counts[finding.severity]++
  }
  return counts
}

/** Keep a table cell from breaking the table, HTML details tags, code spans, or reference links. */
function escapeCell(value: string): string {
  return redact(value)
    .replace(/\|/g, '\\|')
    .replace(/`/g, '\\`')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n]+/g, ' ')
    .replace(/#(\d)/g, '#​$1')
}
