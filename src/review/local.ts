import type { ReviewFinding, ReviewResult } from './findings'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { STABLE_DIFF_OPTIONS } from './diff'

/** Which local changes to review. */
export type DiffMode = 'working' | 'staged' | 'branch'

/** How to render a local review. */
export type ReviewFormat = 'pretty' | 'json' | 'github' | 'agent'

/** Every format the CLI accepts, for validation and help text. */
export const REVIEW_FORMATS: ReviewFormat[] = ['pretty', 'json', 'github', 'agent']

/**
 * Git arguments producing the diff for a mode.
 *
 * `working` deliberately includes staged changes too (`git diff HEAD`): a
 * pre-commit review that ignored what you just staged would miss the very
 * changes you are about to commit.
 *
 * @param mode - Which changes to collect
 * @param base - Base ref, used by `branch`
 * @returns Arguments to pass to `git`
 */
export function diffArgsFor(mode: DiffMode, base: string): string[] {
  switch (mode) {
    case 'staged':
      return ['diff', ...STABLE_DIFF_OPTIONS, '--cached']
    case 'branch':
      // Three-dot: what this branch added, not what the base moved on to.
      return ['diff', ...STABLE_DIFF_OPTIONS, `${base}...HEAD`]
    case 'working':
      return ['diff', ...STABLE_DIFF_OPTIONS, 'HEAD']
  }
}

/**
 * The root of the repository containing a directory.
 *
 * @param cwd - Directory to start from
 * @throws {Error} When the directory is not in a git repository
 */
export async function repositoryRoot(cwd: string = process.cwd()): Promise<string> {
  return (await runGit(['rev-parse', '--show-toplevel'], cwd)).trim()
}

/**
 * Collect a local diff.
 *
 * `working` includes files git does not track yet: a new file is as much a
 * part of the change as an edited one, and the easiest place to leave a secret.
 *
 * @param mode - Which changes to review
 * @param base - Base ref for branch mode
 * @param cwd - Repository directory
 * @returns The unified diff, empty when nothing changed
 * @throws {Error} When git fails, with git's own message
 */
export async function collectLocalDiff(mode: DiffMode, base: string, cwd?: string): Promise<string> {
  if (mode === 'branch' && (!base || base.startsWith('-')))
    throw new Error(`Invalid git base ref: ${JSON.stringify(base)}`)

  return mode === 'working'
    ? collectWorkingDiff(await repositoryRoot(cwd))
    : runGit(diffArgsFor(mode, base), cwd)
}

/**
 * Diff the working tree, untracked files included.
 *
 * Git only diffs files its index knows. They are added to a copy of the index,
 * so the one the user is staging into stays as it is.
 */
async function collectWorkingDiff(root: string): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'buddy-index-'))
  try {
    const index = join(scratch, 'index')
    const current = Bun.file(resolve(root, (await runGit(['rev-parse', '--git-path', 'index'], root)).trim()))
    // A repository nothing was ever staged in has no index.
    if (await current.exists())
      await Bun.write(index, current)

    const env = { GIT_INDEX_FILE: index }
    await runGit(['add', '--intent-to-add', '--', '.'], root, env)

    // Before the first commit there is no HEAD, and everything is new.
    const hasCommits = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], root).then(() => true, () => false)
    const base = hasCommits ? 'HEAD' : (await runGit(['hash-object', '-t', 'tree', '--stdin'], root)).trim()
    return await runGit(['diff', ...STABLE_DIFF_OPTIONS, base], root, env)
  }
  finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

async function runGit(args: string[], cwd?: string, env: Record<string, string> = {}): Promise<string> {
  const proc = Bun.spawn(['git', ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0)
    throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${exitCode}`}`)

  return stdout
}

const SEVERITY_ICON: Record<ReviewFinding['severity'], string> = {
  critical: '🛑',
  major: '⚠️',
  minor: '💡',
  nit: '🔹',
}

/**
 * Render a review for a terminal.
 *
 * Grouped by file rather than by severity, because that is the order the
 * reader will open them in.
 */
export function formatPretty(result: ReviewResult): string {
  const lines: string[] = ['', result.summary, '']

  if (result.findings.length === 0) {
    lines.push('✅ Nothing to report.')
    // Still reported: "clean" and "not checked" are different answers, and a
    // review that omitted a file has given the second one.
    if (result.omittedFiles.length > 0)
      lines.push(`Not reviewed: ${result.omittedFiles.join(', ')}`)
    if (result.partialFiles?.length)
      lines.push(`Too large to review in full: ${result.partialFiles.join(', ')}`)
    if (result.remainingFiles?.length)
      lines.push(`No room for: ${result.remainingFiles.join(', ')}. Set ai.review.maxPasses to review more at once.`)
    return `${lines.join('\n')}\n`
  }

  const byFile = new Map<string, ReviewFinding[]>()
  for (const finding of result.findings) {
    const existing = byFile.get(finding.path)
    if (existing)
      existing.push(finding)
    else
      byFile.set(finding.path, [finding])
  }

  for (const [path, findings] of byFile) {
    lines.push(`${path}`)
    for (const finding of [...findings].sort((a, b) => a.line - b.line)) {
      const tool = finding.tool ? ` [${finding.tool}]` : ''
      lines.push(`  ${SEVERITY_ICON[finding.severity]} ${finding.line}: ${finding.message}${tool}`)
      if (finding.suggestion)
        lines.push(`     suggested: ${finding.suggestion}`)
    }
    lines.push('')
  }

  const counts = countBySeverity(result.findings)
  lines.push(`${result.findings.length} finding(s): ${
    Object.entries(counts).map(([severity, count]) => `${count} ${severity}`).join(', ')
  }`)

  if (result.omittedFiles.length > 0)
    lines.push(`Not reviewed: ${result.omittedFiles.join(', ')}`)
  if (result.partialFiles?.length)
    lines.push(`Too large to review in full: ${result.partialFiles.join(', ')}`)
  if (result.remainingFiles?.length)
    lines.push(`No room for: ${result.remainingFiles.join(', ')}. Set ai.review.maxPasses to review more at once.`)

  return `${lines.join('\n')}\n`
}

/**
 * Render a review as GitHub Actions workflow commands.
 *
 * Actions renders these as annotations on the diff, so a local review and a CI
 * review put the comment in the same place.
 */
export function formatGithub(result: ReviewResult): string {
  return result.findings
    .map((finding) => {
      const level = finding.severity === 'critical' || finding.severity === 'major' ? 'error' : 'warning'
      // Newlines and the characters that delimit a workflow command have to be
      // escaped or the annotation is truncated at the first one.
      const escapeProp = (value: string): string => value
        .replace(/%/g, '%25')
        .replace(/\r/g, '%0D')
        .replace(/\n/g, '%0A')
        .replace(/:/g, '%3A')
        .replace(/,/g, '%2C')
      const message = finding.message
        .replace(/%/g, '%25')
        .replace(/\r/g, '%0D')
        .replace(/\n/g, '%0A')
      return `::${level} file=${escapeProp(finding.path)},line=${finding.line}::${message}`
    })
    .join('\n')
}

/**
 * Render a review as a prompt block for a coding agent.
 *
 * The point is `buddy review --format agent | claude`: the output has to
 * be an instruction, not a report, and it has to carry enough location
 * information for the agent to find each site without re-deriving it.
 */
export function formatAgent(result: ReviewResult): string {
  if (result.findings.length === 0)
    return 'A code review of the current changes found nothing to fix.\n'

  const lines = [
    'Fix the code review findings below in this repository.',
    '',
    'Rules:',
    '- Change only what a finding asks for. Do not refactor surrounding code.',
    '- If you disagree with a finding, say so and leave the code alone rather than',
    '  making a change you do not believe in.',
    '- Run the repository\'s tests when you are done.',
    '',
    `Context: ${result.summary}`,
    '',
    'Findings:',
    '',
  ]

  for (const finding of result.findings) {
    lines.push(`${finding.path}:${finding.line} (${finding.severity})`)
    lines.push(`  ${finding.message}`)
    if (finding.suggestion)
      lines.push(`  Suggested replacement for that line:\n    ${finding.suggestion}`)
    lines.push('')
  }

  return lines.join('\n')
}

/** Count findings per severity, omitting severities with none. */
export function countBySeverity(findings: ReviewFinding[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const finding of findings)
    counts[finding.severity] = (counts[finding.severity] ?? 0) + 1
  return counts
}

/** A review that had nothing to look at, for consumers that expect a report. */
export function emptyReview(summary: string): ReviewResult {
  return { summary, walkthrough: [], findings: [], unplaced: [], effort: 1, omittedFiles: [] }
}

/**
 * Render a review in the requested format.
 *
 * @param result - The review to render
 * @param format - Output format
 * @returns The rendered review
 */
export function formatReview(review: ReviewResult, format: ReviewFormat): string {
  const { unplaced = [], ...placed } = review
  // The distinction only matters where findings are attached to lines.
  const result: ReviewResult = { ...placed, findings: [...placed.findings, ...unplaced] }
  switch (format) {
    case 'json':
      return `${JSON.stringify(result, null, 2)}\n`
    case 'github':
      return `${formatGithub(result)}\n`
    case 'agent':
      return formatAgent(result)
    case 'pretty':
      return formatPretty(result)
  }
}

/**
 * Apply a finding's suggestion to a file in the working tree.
 *
 * Replaces exactly the flagged line. A suggestion spanning several lines is
 * written as several lines at that position, which is what a reviewer applying
 * it by hand would do.
 *
 * @param content - Current file content
 * @param line - 1-based line to replace
 * @param suggestion - Replacement text
 * @returns The new content, or null when the line is out of range
 */
export function applySuggestion(content: string, line: number, suggestion: string): string | null {
  const lines = content.split('\n')
  // Non-integer or out-of-range lines would corrupt an unrelated line.
  if (!Number.isInteger(line) || line < 1 || line > lines.length)
    return null

  lines.splice(line - 1, 1, ...suggestion.split('\n'))
  return lines.join('\n')
}

const VALID_SEVERITIES: ReviewFinding['severity'][] = ['critical', 'major', 'minor', 'nit']

export function isValidSeverity(value: string): value is ReviewFinding['severity'] {
  return (VALID_SEVERITIES as string[]).includes(value)
}

/**
 * Whether a review's findings should fail a command.
 *
 * @param findings - The review's findings
 * @param threshold - Lowest severity that counts as a failure
 */
export function shouldFail(findings: ReadonlyArray<Pick<ReviewFinding, 'severity'>>, threshold: ReviewFinding['severity'] = 'major'): boolean {
  const limit = VALID_SEVERITIES.indexOf(threshold)
  if (limit === -1)
    return false

  return findings.some((finding) => {
    const rank = VALID_SEVERITIES.indexOf(finding.severity)
    return rank !== -1 && rank <= limit
  })
}
