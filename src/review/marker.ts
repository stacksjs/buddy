import type { FindingSeverity } from './findings'

/** Where a finding Buddy reported stands. */
export type FindingStatus = 'open' | 'resolved' | 'dismissed'

/** A finding Buddy has reported, as it is remembered between reviews. */
export interface TrackedFinding {
  /** Short stable id, also embedded in the inline comment */
  id: string
  path: string
  severity: FindingSeverity
  category: string
  /** The message, shortened */
  message: string
  /** Hash of the flagged line, which survives the line moving */
  anchor: string
  /** Analyzer that produced it; absent for the model's own */
  tool?: string
  /**
   * `resolved` once the code no longer has the problem, `dismissed` once a
   * maintainer closed its thread. A dismissed finding is not raised again; a
   * resolved one that comes back is.
   */
  status: FindingStatus
}

/** What earlier reviews of a pull request established. */
export interface ReviewState {
  schemaVersion: number
  /** Head commit of the last review */
  reviewedSha: string
  /** ISO timestamp of the last review */
  reviewedAt: string
  /** Everything reported so far */
  findings: TrackedFinding[]
  /**
   * Hash of each reviewed file's patch, so an unchanged file is not sent again.
   * One the model has seen only the start of has `@line` after it, the line of
   * the patch to go on at.
   */
  files: Record<string, string>
  /** Set when a maintainer paused reviews on this pull request */
  paused?: boolean
}

/** Review state without the version the serializer adds. */
export type ReviewStateInput = Omit<ReviewState, 'schemaVersion'>

const MARKER_OPEN = '<!-- buddy:review'

/** Matches a marker that ends its comment, which is the only place Buddy writes one. */
const TRAILING_MARKER = /<!--\s*buddy:review\s+v(\d+)\s*((?:(?!<!--|-->)[\s\S])*?)-->\s*$/

const FINDING_MARKER = /<!--\s*buddy:finding\s+([\w-]+)\s*-->/

/** Schema version emitted by this build. Version 1 lived in the PR description. */
export const REVIEW_STATE_VERSION = 2

/**
 * Longest marker to write. GitHub limits a comment to 65,536 characters, and
 * the review it is attached to needs most of them.
 */
const MAX_MARKER_LENGTH = 24_000

/** State of a pull request nobody has reviewed. */
export function emptyReviewState(): ReviewStateInput {
  return { reviewedSha: '', reviewedAt: new Date(0).toISOString(), findings: [], files: {} }
}

/**
 * Render review state as a hidden comment.
 *
 * Kept on the pull request rather than in a database because the runtime is a
 * CI job with no storage of its own. It has to end the comment it is part of.
 *
 * When the state is too large, what costs least to forget goes first: resolved
 * findings, then file hashes (those files are reviewed again), then dismissed
 * findings. Open findings are kept longest, because `--fail-on` relies on them.
 *
 * @param state - State to store
 * @returns The hidden comment
 */
export function serializeReviewState(state: ReviewStateInput): string {
  const attempts: ReviewStateInput[] = [
    state,
    { ...state, findings: state.findings.filter(finding => finding.status !== 'resolved') },
  ]
  attempts.push({ ...attempts[1]!, files: {} })
  attempts.push({ ...attempts[2]!, findings: state.findings.filter(finding => finding.status === 'open') })

  for (const attempt of attempts) {
    const rendered = render(attempt)
    if (rendered.length <= MAX_MARKER_LENGTH)
      return rendered
  }

  const open = attempts[3]!
  const bySeverity = [...open.findings].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  while (render({ ...open, findings: bySeverity }).length > MAX_MARKER_LENGTH)
    bySeverity.pop()
  return render({ ...open, findings: bySeverity })
}

const SEVERITY_RANK: Record<FindingSeverity, number> = { critical: 0, major: 1, minor: 2, nit: 3 }

function render(state: ReviewStateInput): string {
  // Escaped so that no message or path can close the comment early.
  const json = JSON.stringify({ schemaVersion: REVIEW_STATE_VERSION, ...state } satisfies ReviewState)
    .replaceAll('-->', '--\\u003e')
    .replaceAll('<!--', '\\u003c!--')
  return `${MARKER_OPEN} v${REVIEW_STATE_VERSION}\n${json}\n-->`
}

/**
 * Read review state back out of one of Buddy's own comments.
 *
 * Never pass text somebody else can write or edit, such as a pull request's
 * description: state decides whether a review happens at all.
 *
 * @param body - Comment body
 * @returns The state, or null when the comment carries none this build can read
 */
export function parseReviewState(body: string | null | undefined): ReviewState | null {
  const match = body ? TRAILING_MARKER.exec(body) : null
  if (!match || Number(match[1]) !== REVIEW_STATE_VERSION)
    return null

  try {
    const parsed = JSON.parse(match[2]!.trim()) as Partial<ReviewState>
    if (typeof parsed.reviewedSha !== 'string')
      return null

    return {
      schemaVersion: REVIEW_STATE_VERSION,
      reviewedSha: parsed.reviewedSha,
      reviewedAt: typeof parsed.reviewedAt === 'string' ? parsed.reviewedAt : new Date(0).toISOString(),
      findings: Array.isArray(parsed.findings) ? parsed.findings.filter(isTrackedFinding) : [],
      files: isStringRecord(parsed.files) ? parsed.files : {},
      ...(parsed.paused ? { paused: true } : {}),
    }
  }
  catch {
    return null
  }
}

/**
 * The most recent review state among Buddy's comments on a pull request.
 *
 * @param bodies - Buddy's own comments, oldest first
 * @returns The newest state, or null when Buddy has not reviewed yet
 */
export function latestReviewState(bodies: readonly string[]): ReviewState | null {
  for (const body of [...bodies].reverse()) {
    const state = parseReviewState(body)
    if (state)
      return state
  }
  return null
}

/**
 * Defuse review markers in text Buddy did not compose itself.
 *
 * Buddy posts text that a model wrote after reading a pull request. Without
 * this, a pull request could ask for a comment that ends in a marker, and the
 * next review would believe it.
 *
 * @param text - Text about to be posted
 * @returns The text with any marker made inert
 */
export function neutralizeMarkers(text: string): string {
  return text.replace(/<!--(?=\s*buddy:(?:review|finding)\b)/gi, '&lt;!--')
}

/** The hidden tag that ties an inline comment to its tracked finding. */
export function findingMarker(id: string): string {
  return `<!-- buddy:finding ${id} -->`
}

/** The tracked finding an inline comment belongs to, or null. */
export function parseFindingMarker(body: string): string | null {
  return FINDING_MARKER.exec(body)?.[1] ?? null
}

/**
 * Whether a pull request needs reviewing.
 *
 * @param state - Previous review state, if any
 * @param headSha - Current head commit
 */
export function needsReview(state: Pick<ReviewState, 'reviewedSha' | 'paused'> | null, headSha: string): boolean {
  if (state?.paused)
    return false

  return state?.reviewedSha !== headSha
}

function isTrackedFinding(value: unknown): value is TrackedFinding {
  if (typeof value !== 'object' || value === null)
    return false
  const finding = value as Record<string, unknown>
  return ['id', 'path', 'severity', 'category', 'message', 'anchor'].every(key => typeof finding[key] === 'string')
    && String(finding.severity) in SEVERITY_RANK
    && ['open', 'resolved', 'dismissed'].includes(String(finding.status))
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every(entry => typeof entry === 'string')
}
