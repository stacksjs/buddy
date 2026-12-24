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
  /** Set when there are changes to the file that cannot be shown; differs per version of the file */
  unavailable?: string
  /** What the hunks do not say, such as a new file mode */
  note?: string
}

/** A parsed unified diff. */
export interface ParsedDiff {
  files: DiffFile[]
  /** Total added plus removed lines, for sizing the review */
  changedLines: number
}

/** Stands in for the hunks of a file whose changes the platform withheld. */
const UNAVAILABLE = /^buddy: changes unavailable \((.*)\)$/
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

const QUOTED = '"((?:\\\\.|[^"\\\\])*)"'
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 }

/** Unescape a git C-quoted path (decoding octal byte sequences as UTF-8). */
function unescapeGitPath(raw: string): string {
  const encoder = new TextEncoder()
  const bytes = [...raw.matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/gsu)].flatMap(([, octal, escaped, plain]) => {
    if (octal)
      return [Number.parseInt(octal, 8)]
    if (escaped)
      return ESCAPES[escaped] ?? [...encoder.encode(escaped)]
    return [...encoder.encode(plain)]
  })
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/** Read a path as git writes one: quoted when it has to be, else ending at a tab or the end of the line. */
function readPath(text: string): string {
  const quoted = new RegExp(`^${QUOTED}`).exec(text)
  return quoted ? unescapeGitPath(quoted[1]!) : text.replace(/\t.*$/, '')
}

/** The two paths of a `diff --git` line, null when it cannot be told where one ends. */
function parseFileHeader(line: string): { oldPath: string, newPath: string } | null {
  const rest = line.slice('diff --git '.length)
  const pathOf = (text: string): string => readPath(text).slice(2)

  const quotedFirst = new RegExp(`^(${QUOTED}) (.+)$`).exec(rest)
  if (quotedFirst)
    return { oldPath: pathOf(quotedFirst[1]!), newPath: pathOf(quotedFirst[3]!) }
  const quotedLast = new RegExp(`^(a/.+) (${QUOTED})$`).exec(rest)
  if (quotedLast)
    return { oldPath: pathOf(quotedLast[1]!), newPath: pathOf(quotedLast[2]!) }

  // Nothing marks where an unquoted path with spaces ends, but both are the
  // same unless the file was renamed, which has lines of its own.
  const half = (rest.length - 1) / 2
  if (rest[half] === ' ' && pathOf(rest.slice(0, half)) === pathOf(rest.slice(half + 1)))
    return { oldPath: pathOf(rest.slice(0, half)), newPath: pathOf(rest.slice(half + 1)) }
  const [, oldPath, newPath] = /^a\/(.+?) b\/(.+)$/.exec(rest) ?? []
  return oldPath && newPath ? { oldPath, newPath } : null
}

const FILE_KINDS: Record<string, string> = { 120000: 'symbolic link', 160000: 'submodule' }

/** Work out what a file's part of a diff is about from the lines before its first hunk. */
function describeFile(lines: readonly string[]): Omit<DiffFile, 'commentableLines' | 'patch'> {
  const [header = '', ...details] = lines
  const after = (prefix: string): string | undefined => details.find(line => line.startsWith(prefix))?.slice(prefix.length)
  const sideOf = (prefix: string): string | undefined => {
    const text = after(prefix)
    return text === undefined || text === '/dev/null' ? undefined : readPath(text).slice(2)
  }

  // The header is ambiguous where the lines under it are not.
  const named = parseFileHeader(header)
  const from = after('rename from ') ?? after('copy from ')
  const to = after('rename to ') ?? after('copy to ')
  const oldPath = from !== undefined ? readPath(from) : sideOf('--- ') ?? named?.oldPath
  const newPath = to !== undefined ? readPath(to) : sideOf('+++ ') ?? named?.newPath
  const path = newPath ?? oldPath ?? header.slice('diff --git '.length)

  const newMode = after('new file mode ') ?? after('new mode ')
  const mode = newMode ?? after('deleted file mode ') ?? / (\d{6})$/.exec(after('index ') ?? '')?.[1]
  const status = after('new file mode ') !== undefined || after('copy from ') !== undefined
    ? 'added'
    : after('deleted file mode ') !== undefined
      ? 'deleted'
      : oldPath !== undefined && oldPath !== path ? 'renamed' : 'modified'

  const isBinary = details.some(line => /^(?:Binary files .* differ|GIT binary patch)$/.test(line))
  const withheld = details.map(line => UNAVAILABLE.exec(line)?.[1]).find(reason => reason !== undefined)
  const unavailable = withheld
    ?? (newPath === undefined && oldPath === undefined ? 'its name could not be read' : undefined)
    ?? (isBinary && status !== 'deleted' ? `binary ${after('index ') ?? ''}`.trim() : undefined)

  const notes = [
    FILE_KINDS[mode ?? ''],
    after('old mode ') !== undefined ? `mode changed from ${after('old mode ')} to ${newMode}` : undefined,
    status === 'added' && newMode === '100755' ? 'executable' : undefined,
  ].filter(note => note !== undefined)

  return {
    path,
    ...(status === 'renamed' ? { previousPath: oldPath } : {}),
    status,
    ...(unavailable !== undefined ? { unavailable } : {}),
    ...(notes.length > 0 ? { note: notes.join(', ') } : {}),
  }
}

/** The head-side text of several lines in a row, or undefined when the diff does not show them all. */
export function headText(file: DiffFile, line: number, endLine: number = line): string | undefined {
  const lines: string[] = []
  for (let current = line; current <= endLine; current++) {
    const text = headLineText(file, current)
    if (text === undefined)
      return undefined
    lines.push(text)
  }
  return lines.join('\n')
}

/** Read the exact head-side text at an anchor without consulting a local checkout. */
export function headLineText(file: DiffFile, line: number): string | undefined {
  return headLine(file, line)?.text
}

/** A line of the head side: its text and, unless the change added it, its number before the change. */
export function headLine(file: DiffFile, line: number): { text: string, oldLine?: number } | undefined {
  let head: number | undefined
  let old = 0
  let oldRemaining = 0
  let newRemaining = 0
  for (const rawEntry of file.patch.split('\n')) {
    const entry = rawEntry.endsWith('\r') ? rawEntry.slice(0, -1) : rawEntry
    const hunk = entry.match(HUNK_HEADER)
    if (hunk) {
      old = Number(hunk[1])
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
      if (head === line)
        return { text: entry.slice(1) }
      head++
      newRemaining--
    }
    else if (entry.startsWith('-')) {
      old++
      oldRemaining--
    }
    else if (entry.startsWith(' ') || (entry === '' && oldRemaining > 0 && newRemaining > 0)) {
      if (head === line)
        return { text: entry.slice(1), oldLine: old }
      head++
      old++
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

  /** Lines before the first hunk of the file being read, null before the first file */
  let details: string[] | null = null
  let commentableLines = new Set<number>()
  let patchLines: string[] = []
  let headLine = 0
  let oldRemaining = 0
  let newRemaining = 0

  const flush = (): void => {
    if (details)
      files.push({ ...describeFile(details), commentableLines, patch: patchLines.join('\n') })
    commentableLines = new Set()
    patchLines = []
    oldRemaining = 0
    newRemaining = 0
  }

  for (const rawLine of diff.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    // Lines of a hunk never start with this, so nothing in one ends the file.
    if (line.startsWith('diff --git ')) {
      flush()
      details = [line]
      continue
    }

    if (!details)
      continue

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
    if (patchLines.length === 0) {
      details.push(line)
      continue
    }

    if (line.startsWith('\\ No newline at end of file')) {
      patchLines.push(line)
      continue
    }

    if (oldRemaining <= 0 && newRemaining <= 0)
      continue

    patchLines.push(line)

    if (line.startsWith('+')) {
      commentableLines.add(headLine)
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
      commentableLines.add(headLine)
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
  /** File modes such as `100755`, where the platform lists them */
  oldMode?: string
  newMode?: string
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
  return files.map(({ path, previousPath = path, status, patch, unavailable, oldMode, newMode }) => [
    `diff --git a/${previousPath} b/${path}`,
    ...(status === 'added' ? [`new file mode ${newMode ?? '100644'}`] : []),
    ...(status === 'deleted' ? [`deleted file mode ${oldMode ?? '100644'}`] : []),
    ...(oldMode && newMode && oldMode !== newMode && (status === 'modified' || status === 'renamed') ? [`old mode ${oldMode}`, `new mode ${newMode}`] : []),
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
    const header = `--- ${file.path} (${[file.status, file.note].filter(Boolean).join(', ')}) ---\n${start > 0 ? '… [the changes before this were reviewed already]\n' : ''}`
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
