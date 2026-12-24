/** One changed file in a diff. */
export interface DiffFile {
  /** Path on the head side, or the old path for deletions */
  path: string
  /** Previous path when the file was renamed */
  previousPath?: string
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  /**
   * Line numbers on the head side that appear in the diff.
   *
   * A review comment can only be anchored to a line the diff touches, so this
   * is what makes an anchor checkable before posting rather than after GitHub
   * rejects it.
   */
  commentableLines: Set<number>
  /** The file's hunks, as unified-diff text */
  patch: string
  /** Set when the platform would not show this file's changes; differs per version of the file */
  unavailable?: string
}

/** A parsed unified diff. */
export interface ParsedDiff {
  files: DiffFile[]
  /** Total added plus removed lines, for sizing the review */
  changedLines: number
}

const FILE_HEADER_PLAIN = /^diff --git a\/(.+?) b\/(.+)$/
const FILE_HEADER_MIXED = /^diff --git (?:\u0022a\/((?:\\.|[^\u0022])*)\u0022|a\/(\S+)) (?:\u0022b\/((?:\\.|[^\u0022])*)\u0022|b\/(\S+))$/
/** Stands in for the hunks of a file whose changes the platform withheld. */
const UNAVAILABLE = /^buddy: changes unavailable \((.*)\)$/
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/** Unescape a git C-quoted path (decoding octal byte sequences as UTF-8). */
function unescapeGitPath(raw: string): string {
  const bytes: number[] = []
  const encoder = new TextEncoder()

  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]
      const oct = raw.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8))
        i += 3
        continue
      }
      if (next === 'n') {
        bytes.push(0x0A)
        i++
        continue
      }
      if (next === 't') {
        bytes.push(0x09)
        i++
        continue
      }
      if (next === 'r') {
        bytes.push(0x0D)
        i++
        continue
      }
      for (const b of encoder.encode(next))
        bytes.push(b)
      i++
      continue
    }
    for (const b of encoder.encode(raw[i]))
      bytes.push(b)
  }

  return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes))
}

function parseFileHeader(line: string): { oldPath: string, newPath: string } | null {
  const mixed = line.match(FILE_HEADER_MIXED)
  if (mixed) {
    const oldPath = mixed[1] !== undefined ? unescapeGitPath(mixed[1]) : mixed[2]
    const newPath = mixed[3] !== undefined ? unescapeGitPath(mixed[3]) : mixed[4]
    return { oldPath, newPath }
  }
  // When both paths are unquoted and contain spaces (including ` b/`), prefer an exact midpoint split
  // if `oldPath === newPath` (the common non-rename case).
  const prefix = 'diff --git a/'
  if (line.startsWith(prefix)) {
    const rest = line.slice(prefix.length)
    const mid = Math.floor((rest.length - 3) / 2)
    if (mid > 0 && rest.slice(mid, mid + 3) === ' b/' && rest.slice(0, mid) === rest.slice(mid + 3)) {
      const samePath = rest.slice(0, mid)
      return { oldPath: samePath, newPath: samePath }
    }
  }
  const plain = line.match(FILE_HEADER_PLAIN)
  if (plain)
    return { oldPath: plain[1], newPath: plain[2] }
  return null
}

/** Read the exact head-side text at an anchor without consulting a local checkout. */
export function headLineText(file: DiffFile, line: number): string | undefined {
  let head: number | undefined
  let oldRemaining = 0
  let newRemaining = 0
  for (const rawEntry of file.patch.split('\n')) {
    const entry = rawEntry.endsWith('\r') ? rawEntry.slice(0, -1) : rawEntry
    const hunk = entry.match(HUNK_HEADER)
    if (hunk) {
      oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2])
      head = Number(hunk[3])
      newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4])
      continue
    }
    if (head === undefined || entry.startsWith('\\ No newline at end of file'))
      continue
    if (oldRemaining <= 0 && newRemaining <= 0)
      continue
    if (entry.startsWith('+')) {
      if (head === line) return entry.slice(1)
      head++
      newRemaining--
    }
    else if (entry.startsWith('-')) {
      oldRemaining--
    }
    else if (entry.startsWith(' ') || (entry === '' && oldRemaining > 0 && newRemaining > 0)) {
      if (head === line) return entry === '' ? '' : entry.slice(1)
      head++
      oldRemaining--
      newRemaining--
    }
  }
}

/**
 * Parse a unified diff into files and commentable line numbers.
 *
 * Written against the diff text rather than a provider's file list because the
 * same parser then serves local review (`git diff`) and PR review (the API's
 * patch field) without a second implementation.
 *
 * @param diff - Unified diff text
 * @returns The changed files, each with the lines a comment may anchor to
 * @example
 * ```ts
 * const parsed = parseUnifiedDiff(await gitDiff('main'))
 * parsed.files[0].commentableLines.has(42)
 * ```
 */
export function parseUnifiedDiff(diff: string): ParsedDiff {
  const files: DiffFile[] = []
  let changedLines = 0

  let current: DiffFile | null = null
  let patchLines: string[] = []
  let headLine = 0
  let oldRemaining = 0
  let newRemaining = 0

  const flush = (): void => {
    if (current) {
      current.patch = patchLines.join('\n')
      files.push(current)
    }
    current = null
    patchLines = []
    oldRemaining = 0
    newRemaining = 0
  }

  for (const rawLine of diff.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const header = parseFileHeader(line)
    if (header) {
      flush()
      current = {
        path: header.newPath,
        ...(header.oldPath !== header.newPath
          ? { previousPath: header.oldPath, status: 'renamed' as const }
          : { status: 'modified' as const }),
        commentableLines: new Set<number>(),
        patch: '',
      }
      patchLines = []
      continue
    }

    if (!current)
      continue

    if (patchLines.length === 0) {
      if (line.startsWith('new file mode'))
        current.status = 'added'
      else if (line.startsWith('deleted file mode'))
        current.status = 'deleted'

      const unavailable = line.match(UNAVAILABLE)
      if (unavailable)
        current.unavailable = unavailable[1]
    }

    const hunk = line.match(HUNK_HEADER)
    if (hunk) {
      oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2])
      headLine = Number(hunk[3])
      newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4])
      patchLines.push(line)
      continue
    }

    // Only lines inside an active hunk carry positions; metadata lines and the
    // trailing empty element from `diff.split('\n')` do not.
    if (patchLines.length === 0)
      continue

    if (line.startsWith('\\ No newline at end of file')) {
      patchLines.push(line)
      continue
    }

    if (oldRemaining <= 0 && newRemaining <= 0)
      continue

    patchLines.push(line)

    if (line.startsWith('+')) {
      current.commentableLines.add(headLine)
      headLine++
      newRemaining--
      changedLines++
    }
    else if (line.startsWith('-')) {
      oldRemaining--
      changedLines++
    }
    else if (line.startsWith(' ') || (line === '' && oldRemaining > 0 && newRemaining > 0)) {
      // Context lines are commentable and advance both old and head counters.
      current.commentableLines.add(headLine)
      headLine++
      oldRemaining--
      newRemaining--
    }
  }

  flush()

  return { files, changedLines }
}

/** A changed file, as a platform's API lists it. */
export interface ListedFile {
  path: string
  previousPath?: string
  status: DiffFile['status']
  /** The file's hunks */
  patch: string
  /** Set when the platform withheld the hunks; identifies this version of the file */
  unavailable?: string
}

/**
 * Write a platform's list of changed files as one unified diff.
 *
 * A file whose changes were withheld keeps its place in the diff, so a review
 * can say it was not looked at.
 *
 * @param files - Changed files with their hunks
 */
export function joinFileDiffs(files: readonly ListedFile[]): string {
  return files.map(({ path, previousPath = path, status, patch, unavailable }) => [
    `diff --git a/${previousPath} b/${path}`,
    ...(status === 'added' ? ['new file mode 100644'] : []),
    ...(status === 'deleted' ? ['deleted file mode 100644'] : []),
    ...(status === 'renamed' ? [`rename from ${previousPath}`, `rename to ${path}`] : []),
    ...(unavailable !== undefined
      ? [`buddy: changes unavailable (${unavailable})`]
      : patch
        ? [status === 'added' ? '--- /dev/null' : `--- a/${previousPath}`, status === 'deleted' ? '+++ /dev/null' : `+++ b/${path}`, patch.replace(/\n$/, '')]
        : []),
  ].join('\n')).join('\n')
}

/**
 * Write the line number on the new side in front of each line of a patch.
 *
 * A model asked to count from the hunk header is often a few lines off, and
 * its finding then points at nothing.
 */
function numberLines(patch: string): string {
  let line = 0
  return patch.split('\n').map((entry) => {
    const hunk = entry.match(HUNK_HEADER)
    if (hunk) {
      line = Number(hunk[3])
      return entry
    }
    if (entry.startsWith('-') || entry.startsWith('\\'))
      return `${' '.repeat(6)}${entry}`
    return `${String(line++).padStart(5)} ${entry}`
  }).join('\n')
}

/**
 * Render a diff for the model, dropping files it should not spend context on.
 *
 * Lockfiles and generated output are the bulk of a dependency PR's diff and
 * carry no reviewable decisions, so excluding them is what makes reviewing a
 * large update PR affordable at all.
 *
 * Every file is given `maxCharsPerFile` first, so one large file cannot crowd
 * out the others. What is left of the total then goes to the files that need
 * more. A file that still does not fit is cut and reported as partial.
 *
 * What was cut can be shown next time by passing `resumeAt` back as `startAt`.
 * Files nobody has seen any of go first.
 *
 * @param diff - Parsed diff
 * @param options - Size caps, which files to include, and the line of each
 * file's patch to start at
 * @returns Diff text to hand to the model, the files in it, those of them that
 * were cut, where each of those goes on, and the files left out: `omitted`
 * because they are not to be shown, `remaining` because they did not fit
 */
export function renderDiffForReview(
  diff: ParsedDiff,
  options: {
    maxCharsPerFile?: number
    maxTotalChars?: number
    include?: (path: string) => boolean
    startAt?: ReadonlyMap<string, number>
  } = {},
): { text: string, files: DiffFile[], partial: string[], resumeAt: Map<string, number>, omitted: string[], remaining: string[] } {
  const maxPerFile = options.maxCharsPerFile ?? 20_000
  let room = options.maxTotalChars ?? 120_000
  const include = options.include ?? (() => true)
  const startOf = (file: DiffFile): number => options.startAt?.get(file.path) ?? 0

  const isShowable = (file: DiffFile): boolean => include(file.path) && file.unavailable === undefined
  const omitted = diff.files.filter(file => !isShowable(file)).map(file => file.path)
  const wanted = diff.files.filter(isShowable)
  const remaining: string[] = []
  const shown: Array<{ file: DiffFile, start: number, text: string, size: number }> = []

  for (const file of [...wanted.filter(file => !startOf(file)), ...wanted.filter(startOf)]) {
    const start = startOf(file)
    const text = numberLines(file.patch).split('\n').slice(start).join('\n')
    const size = Math.min(text.length, maxPerFile)
    if (size > room) {
      remaining.push(file.path)
      continue
    }
    shown.push({ file, start, text, size })
    room -= size
  }

  const partial: string[] = []
  const resumeAt = new Map<string, number>()
  const chunks = shown.map(({ file, start, text, size }) => {
    const extra = Math.min(text.length - size, room)
    room -= extra
    const end = size + extra
    const header = `--- ${file.path} (${file.status}) ---\n${start > 0 ? '… [the changes before this were reviewed already]\n' : ''}`
    if (end >= text.length)
      return header + text

    partial.push(file.path)
    const lastLine = text.lastIndexOf('\n', end)
    // A single line too long to show is not going to fit the next time either.
    const visible = text.slice(0, lastLine > 0 ? lastLine : end)
    const nextLine = text.indexOf('\n', visible.length)
    if (nextLine !== -1)
      resumeAt.set(file.path, start + visible.split('\n').length)
    return `${header}${visible}\n… [the rest of this file's changes are not shown]`
  })

  return { text: chunks.join('\n\n'), files: shown.map(({ file }) => file), partial, resumeAt, omitted, remaining }
}

/**
 * Options that pin git's diff output to the format the parser reads.
 *
 * Every one of these can be changed by a user's git config, and a diff in
 * another format parses as no changes at all.
 */
export const STABLE_DIFF_OPTIONS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--submodule=short',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const

/**
 * Collect a unified diff between two refs using local git.
 *
 * @param base - Ref to diff against
 * @param head - Ref to diff, defaulting to the working tree
 * @param cwd - Repository directory
 * @returns Unified diff text, empty when there are no changes
 */
export async function collectGitDiff(base: string, head?: string, cwd?: string): Promise<string> {
  if (!base || base.startsWith('-'))
    throw new Error(`Invalid git base ref: ${JSON.stringify(base)}`)
  if (head !== undefined && (!head || head.startsWith('-')))
    throw new Error(`Invalid git head ref: ${JSON.stringify(head)}`)

  const args = head
    ? ['diff', ...STABLE_DIFF_OPTIONS, `${base}...${head}`]
    : ['diff', ...STABLE_DIFF_OPTIONS, base]

  const proc = Bun.spawn(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  // Drain stderr concurrently with stdout so a large stderr buffer cannot deadlock git.
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (exitCode !== 0) {
    throw new Error(`git diff failed: ${stderr.trim() || `exit ${exitCode}`}`)
  }

  return stdout
}
