import type { ReviewComment } from '../git/provider'
import type { ReviewFinding, ReviewResult } from './findings'
import type { ReviewStateInput } from './marker'
import { redact } from '../ai/redact'
import { inertText } from '../utils/markdown'
import { replacementLines } from './findings'
import { findingMarker, neutralizeMarkers, serializeReviewState } from './marker'
import { findingId } from './tracking'

/** Emoji per severity, matching the dashboard's visual language. */
const SEVERITY_BADGE: Record<ReviewFinding['severity'], string> = {
  critical: '🔴 critical',
  major: '🟠 major',
  minor: '🟡 minor',
  nit: '⚪ nit',
}

/** An inline comment ready for the review API. */
export interface InlineComment extends ReviewComment {
  side: 'RIGHT'
}

/** A complete review, ready to post. */
export interface PreparedReview {
  /** Summary comment body, ending in the state marker when there is state to keep */
  body: string
  comments: InlineComment[]
  /** `REQUEST_CHANGES` only when configured and warranted */
  event: 'COMMENT' | 'REQUEST_CHANGES'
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
  let body = `**${SEVERITY_BADGE[finding.severity]}** · \`${finding.category}\`${source}\n\n${inertText(redact(finding.message))}`

  if (typeof finding.suggestion === 'string') {
    const lines = replacementLines(finding.suggestion)
    // Use a fence strictly longer than any backtick run inside the suggestion
    // so suggestions containing triple backticks (e.g. Markdown or JSDoc)
    // cannot prematurely close the suggestion block.
    let longestRun = 0
    for (const match of finding.suggestion.matchAll(/`+/g)) {
      if (match[0].length > longestRun)
        longestRun = match[0].length
    }
    const fence = '`'.repeat(Math.max(3, longestRun + 1))
    const block = [...lines, fence].join('\n')
    if (options?.suggestions !== false)
      body += `\n\n${fence}suggestion\n${block}`
    else
      body += lines.length > 0 ? `\n\nSuggested replacement:\n\n${fence}\n${block}` : '\n\nSuggested fix: delete this.'
  }

  return body
}

/**
 * Build the summary comment and inline comments for a review.
 *
 * @param result - Review output
 * @param options - State to record and gating behaviour
 * @returns A review ready to hand to the provider
 */
export function prepareReview(
  result: ReviewResult,
  options: {
    /**
     * State to leave on the pull request for the next review. Omitted when this
     * review does not count as one, such as a summary on its own.
     */
    state?: ReviewStateInput
    /** Severity at which to request changes rather than comment */
    requestChangesOn?: 'never' | 'critical'
    /** Whether the platform renders suggestion blocks (default: it does) */
    suggestions?: boolean
  } = {},
): PreparedReview {
  const comments: InlineComment[] = result.findings.map(finding => ({
    path: finding.path,
    line: finding.endLine ?? finding.line,
    ...(finding.endLine === undefined ? {} : { startLine: finding.line }),
    side: 'RIGHT' as const,
    // The tag lets a resolved thread be matched to the finding it was about.
    body: `${neutralizeMarkers(renderFinding(finding, { suggestions: options.suggestions !== false }))}\n\n${findingMarker(findingId(finding))}`,
  }))

  const counts = countBySeverity([...result.findings, ...(result.unplaced ?? [])])
  const hasCritical = counts.critical > 0

  return {
    body: renderSummary(result, counts, options.state),
    comments,
    event: options.requestChangesOn === 'critical' && hasCritical ? 'REQUEST_CHANGES' : 'COMMENT',
  }
}

/**
 * Render findings the platform could not anchor as one ordinary comment.
 *
 * @param comments - The comments that were not placed
 */
export function renderUnplaced(comments: readonly ReviewComment[]): string {
  const sections = comments.map(comment => `### \`${escapeCell(comment.path)}:${commentLines(comment)}\`\n\n${comment.body}`)
  return `These findings could not be attached to their lines:\n\n${sections.join('\n\n')}`
}

/** The lines a comment is attached to, such as `12` or `12-15`. */
export function commentLines({ line, startLine }: Pick<ReviewComment, 'line' | 'startLine'>): string {
  return startLine === undefined ? String(line) : `${startLine}-${line}`
}

/** GitHub's limit on the length of a comment. */
const MAX_COMMENT_LENGTH = 65_536

function renderSummary(
  result: ReviewResult,
  counts: Record<ReviewFinding['severity'], number>,
  state: ReviewStateInput | undefined,
): string {
  let opening = `## 🔍 Review\n\n${result.summary ? inertText(redact(result.summary)) : '_No summary produced._'}\n\n`

  const unplaced = result.unplaced ?? []
  const total = result.findings.length + unplaced.length
  const effort = Number.isFinite(result.effort) ? Math.min(5, Math.max(0, Math.round(result.effort))) : 3
  const effortBar = '●'.repeat(effort) + '○'.repeat(5 - effort)
  opening += `**Review effort:** ${effortBar} (${effort}/5)\n\n`

  if (total === 0) {
    opening += '**Findings:** none.\n\n'
  }
  else {
    const parts = (Object.keys(SEVERITY_BADGE) as ReviewFinding['severity'][])
      .filter(severity => counts[severity] > 0)
      .map(severity => `${counts[severity]} ${severity}`)
    opening += `**Findings:** ${total} (${parts.join(', ')})${result.findings.length > 0 ? ' — see the inline comments' : ''}.\n\n`
  }

  const listed = unplaced.length === 0
    ? ''
    : `### Not on a changed line\n\n${unplaced
      .map(finding => `\`${escapeCell(finding.path)}:${finding.line}\`\n\n${renderFinding(finding)}`)
      .join('\n\n')}\n\nThese have no conversation to resolve. If one is wrong, \`@buddy full-review\` starts over.\n\n`
  const shortlist = unplaced.length === 0
    ? ''
    : `${unplaced.length} finding(s) are not on a changed line, and too long to list here.\n\n`

  const stillOpen = (state?.findings.filter(finding => finding.status === 'open').length ?? 0) - total
  if (stillOpen > 0)
    opening += `**Still open from earlier reviews:** ${stillOpen}.\n\n`

  let walkthrough = ''
  if (result.walkthrough.length > 0) {
    walkthrough += '<details><summary>Walkthrough</summary>\n\n| File | Change |\n|---|---|\n'
    for (const entry of result.walkthrough)
      walkthrough += `| \`${escapeCell(entry.path)}\` | ${escapeCell(entry.description)} |\n`
    walkthrough += '\n</details>\n\n'
  }

  let omitted = ''
  if (result.omittedFiles.length > 0) {
    // Silent truncation reads as "reviewed everything" when it did not.
    omitted += `<details><summary>${result.omittedFiles.length} file(s) not reviewed</summary>\n\n`
    omitted += `${result.omittedFiles.map(path => `- \`${escapeCell(path)}\``).join('\n')}\n\n</details>\n\n`
  }

  const partial = result.partialFiles ?? []
  if (partial.length > 0) {
    omitted += `<details><summary>${partial.length} file(s) too large to review in full</summary>\n\n`
    omitted += `${partial.map(path => `- \`${escapeCell(path)}\``).join('\n')}\n\n</details>\n\n`
  }
  const remaining = result.remainingFiles ?? []
  if (remaining.length > 0) {
    omitted += `<details><summary>${remaining.length} file(s) there was no room for</summary>\n\n`
    omitted += `${remaining.map(path => `- \`${escapeCell(path)}\``).join('\n')}\n\n</details>\n\n`
  }
  if (partial.length + remaining.length > 0)
    omitted += 'The next review goes on from here. To start it now, comment `@buddy review`.\n\n'
  const unreviewed = [
    result.omittedFiles.length > 0 ? `${result.omittedFiles.length} file(s) were not reviewed.` : '',
    partial.length > 0 ? `${partial.length} file(s) were too large to review in full.` : '',
    remaining.length > 0 ? `There was no room for ${remaining.length} file(s). Comment \`@buddy review\` to go on with them.` : '',
  ].filter(Boolean).join(' ')

  const footer = '---\n\nReply to any comment to discuss it, or comment `@buddy pause` to stop reviewing this PR.\n'
  const marker = state ? serializeReviewState(state) : ''

  // The tables are what grows with the size of a pull request, and what a
  // review can lose without losing its point.
  const layouts = [
    [opening, listed, walkthrough, omitted],
    [opening, listed, omitted],
    [opening, listed, unreviewed && `${unreviewed}\n\n`],
    [opening, shortlist, unreviewed && `${unreviewed}\n\n`],
  ]
  const bodies = layouts.map(parts => neutralizeMarkers(parts.join('')) + footer + marker)
  return bodies.find(body => body.length <= MAX_COMMENT_LENGTH) ?? bodies.at(-1)!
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
    .replace(/#(\d)/g, '#\u200B$1')
    .replace(/(^|\s)@(?=\w)/g, '$1@\u200B')
}
