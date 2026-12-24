/** How much a finding matters, ordered from most to least severe. */
export type FindingSeverity = 'critical' | 'major' | 'minor' | 'nit'

/** Severities in descending order, for sorting and threshold checks. */
export const SEVERITY_ORDER: FindingSeverity[] = ['critical', 'major', 'minor', 'nit']

/** A single reviewable issue. */
export interface ReviewFinding {
  /** Repository-relative path */
  path: string
  /** Line on the head side of the diff, the first one when there are several */
  line: number
  /** Last line the finding is about, when that is not `line` */
  endLine?: number
  severity: FindingSeverity
  /** Short category slug, e.g. `correctness`, `security` */
  category: string
  /** What is wrong and why it matters */
  message: string
  /**
   * What `line` to `endLine` should read instead, when the fix is mechanical.
   * Empty to delete them. Rendered as a committable suggestion.
   */
  suggestion?: string
  /** Tool that produced the finding; absent for model findings */
  tool?: string
}

/** The lines a finding is about, such as `12` or `12-15`. */
export function lineRange({ line, endLine }: Pick<ReviewFinding, 'line' | 'endLine'>): string {
  return endLine === undefined ? String(line) : `${line}-${endLine}`
}

/**
 * The lines a suggestion puts in place of the flagged ones.
 *
 * A model may or may not end the last one with a line break, which is not a
 * line of its own. Nothing at all deletes the flagged lines.
 */
export function replacementLines(suggestion: string): string[] {
  return suggestion === '' ? [] : suggestion.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
}

/** What a review produced. */
export interface ReviewResult {
  /** One-paragraph summary of the change */
  summary: string
  /** Per-file notes for the walkthrough table */
  walkthrough: Array<{ path: string, description: string }>
  findings: ReviewFinding[]
  /** Rough reviewer effort, 1 (trivial) to 5 (demanding) */
  effort: number
  /**
   * Findings in a changed file, on a line the diff does not show. Reported in
   * the summary, because there is no line to attach them to.
   */
  unplaced?: ReviewFinding[]
  /** Files excluded from review, so the report can say so */
  omittedFiles: string[]
  /** Files too large to be shown whole */
  partialFiles?: string[]
  /** Files there was no room for, which the next review starts with */
  remainingFiles?: string[]
}

/** What one pass of the model over a diff produced. */
export interface ReviewPass extends ReviewResult {
  /** Ids of earlier findings the change has fixed */
  resolved: string[]
  unplaced: ReviewFinding[]
  partialFiles: string[]
  remainingFiles: string[]
  /** Files the model was shown to the end */
  reviewedFiles: string[]
  /** For files it was shown the start of, the line of the patch to go on at */
  resumeAt: ReadonlyMap<string, number>
}

/**
 * JSON Schema the model's review output is validated against.
 *
 * Constrained rather than free-form so a finding either anchors to a real file
 * and line or fails validation — a review that renders as prose is impossible
 * to post as inline comments.
 */
export const REVIEW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'One paragraph on what this change does' },
    effort: { type: 'integer', description: 'Reviewer effort, 1 (trivial) to 5 (demanding)' },
    walkthrough: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['path', 'description'],
        additionalProperties: false,
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative path' },
          line: { type: 'integer', description: 'First line it is about, numbered as on the new side of the diff' },
          endLine: { type: 'integer', description: 'Last line it is about, only when that is another line' },
          severity: { type: 'string', enum: SEVERITY_ORDER },
          category: { type: 'string', description: 'Short slug, e.g. correctness or security' },
          message: { type: 'string', description: 'What is wrong and why it matters' },
          suggestion: { type: 'string', description: 'What to put in place of the lines from line to endLine, only when the fix is mechanical. Empty to delete them' },
        },
        required: ['path', 'line', 'severity', 'category', 'message'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'effort', 'walkthrough', 'findings'],
  additionalProperties: false,
}

/**
 * {@link REVIEW_SCHEMA} for a diff that was reviewed before, which also asks
 * what became of the earlier findings.
 */
export const FOLLOW_UP_REVIEW_SCHEMA: Record<string, unknown> = {
  ...REVIEW_SCHEMA,
  properties: {
    ...REVIEW_SCHEMA.properties as Record<string, unknown>,
    resolved: {
      type: 'array',
      items: { type: 'string' },
      description: 'Ids of the earlier findings that no longer apply to the code as it is now',
    },
  },
  required: [...REVIEW_SCHEMA.required as string[], 'resolved'],
}

/**
 * A stable identity for a finding, used to avoid re-posting it.
 *
 * Deliberately excludes the line number: a finding that survives an unrelated
 * edit above it moves line but stays the same finding, and re-posting it on
 * every push is the fastest way to make a review bot ignorable.
 *
 * @param finding - Finding to identify
 */
export function fingerprint(finding: ReviewFinding): string {
  const category = finding.category.trim().toLowerCase()
  const normalized = finding.message.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 120)
  return `${finding.path}:${category}:${normalized}`
}

/**
 * Sort findings by whether a comment can be attached where they point.
 *
 * A finding on a line the diff does not show is set apart rather than moved to
 * a line it does: that would present a guess as a located defect.
 *
 * @param findings - Raw findings from the model or a tool
 * @param anchors - Commentable lines per path
 * @returns Findings with a line to attach to, those with only a file, and those
 * that are malformed or about a file the diff does not have. Each most severe first
 */
export function validateFindings(
  findings: ReviewFinding[],
  anchors: Map<string, Set<number>>,
): { valid: ReviewFinding[], unplaced: ReviewFinding[], dropped: ReviewFinding[] } {
  const valid: ReviewFinding[] = []
  const unplaced: ReviewFinding[] = []
  const dropped: ReviewFinding[] = []

  for (const given of findings) {
    // Some models fill in every optional field, with nothing where there is nothing.
    const { endLine, ...single } = given ?? {}
    const finding: ReviewFinding = Number.isInteger(endLine) && endLine! > single.line ? { ...single, endLine } : single
    const wellFormed = Boolean(
      typeof finding.path === 'string'
      && Number.isInteger(finding.line)
      && typeof finding.message === 'string'
      && finding.message.trim().length > 0
      && typeof finding.category === 'string'
      && finding.category.trim().length > 0
      && (finding.suggestion === undefined || typeof finding.suggestion === 'string')
      && SEVERITY_ORDER.includes(finding.severity),
    )
    if (!wellFormed) {
      dropped.push(given)
      continue
    }

    const lines = anchors.get(finding.path)
    if (lines?.has(finding.line))
      valid.push(isShown(finding, lines) ? finding : { ...single, suggestion: undefined })
    else if (lines)
      unplaced.push(finding)
    else
      dropped.push(finding)
  }

  for (const list of [valid, unplaced])
    list.sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))

  return { valid, unplaced, dropped }
}

/** Whether the diff shows every line a finding is about, so they can be commented on and replaced as one. */
function isShown({ line, endLine = line }: ReviewFinding, lines: ReadonlySet<number>): boolean {
  for (let current = line; current <= endLine; current++) {
    if (!lines.has(current))
      return false
  }
  return true
}
