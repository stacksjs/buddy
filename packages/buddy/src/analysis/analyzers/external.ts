import type { FindingSeverity } from '../../review/findings'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import process from 'node:process'
import { redact } from '../../ai/redact'

/** What running an external tool produced. */
export interface ToolRun {
  stdout: string
  stderr: string
  exitCode: number
}

/** How long a single analyzer invocation may take. */
export const TOOL_TIMEOUT_MS = 60_000
const MAX_TOOL_OUTPUT_BYTES = 16 * 1024 * 1024
const KILL_GRACE_MS = 2_000

/**
 * Guard file paths passed to external linters against CLI flag injection:
 * a PR filename like `--config=evil.js` becomes `./--config=evil.js`.
 */
export function safeToolFiles(files: string[]): string[] {
  return files.map(file => (file.startsWith('-') ? `./${file}` : file))
}

async function readBoundedStream(stream: ReadableStream<Uint8Array> | number | null | undefined, maxBytes: number): Promise<string> {
  if (!stream || typeof stream === 'number')
    return ''

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value)
        continue

      if (total < maxBytes) {
        const remaining = maxBytes - total
        chunks.push(value.byteLength <= remaining ? value : value.subarray(0, remaining))
        total += Math.min(value.byteLength, remaining)
      }
    }
  }
  catch {
    // Process killed mid-stream; return what was collected so far.
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch {}
  }

  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Run an external analyzer.
 *
 * Arguments are passed as an array and never through a shell, so a file path
 * containing shell metacharacters is an argument rather than a command. That
 * matters here more than usual: the paths come from a pull request's diff,
 * which is to say from whoever opened it.
 *
 * A non-zero exit is normal — linters exit non-zero when they find something —
 * so the caller inspects the output rather than the status.
 *
 * @param command - Executable name
 * @param args - Arguments, each passed literally
 * @param cwd - Working directory
 * @returns Captured output and exit status
 */
export async function runTool(command: string, args: string[], cwd: string): Promise<ToolRun> {
  const proc = Bun.spawn([command, ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
    // A linter must never inherit the run's credentials: it is third-party
    // code being pointed at attacker-influenced files.
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: 'C' },
  })

  let exited = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const timeout = setTimeout(() => {
    if (exited)
      return
    try {
      proc.kill('SIGTERM')
    }
    catch {}
    killTimer = setTimeout(() => {
      if (!exited) {
        try {
          proc.kill('SIGKILL')
        }
        catch {}
      }
    }, KILL_GRACE_MS)
  }, TOOL_TIMEOUT_MS)

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBoundedStream(proc.stdout, MAX_TOOL_OUTPUT_BYTES),
      readBoundedStream(proc.stderr, MAX_TOOL_OUTPUT_BYTES),
      proc.exited.then((code) => {
        exited = true
        return code
      }),
    ])

    return { stdout, stderr, exitCode }
  }
  finally {
    exited = true
    clearTimeout(timeout)
    if (killTimer)
      clearTimeout(killTimer)
  }
}

/**
 * Refuse the output of a tool that did not do its job.
 *
 * A linter exits 0 when it found nothing and 1 when it found something. Any
 * other status means it crashed, was killed or rejected its configuration, and
 * its empty output is not a clean result.
 *
 * @param name - Tool to name in the error
 * @param run - What running it produced
 * @returns The same run
 * @throws {Error} When the tool failed, with its own explanation
 */
export function requireCompleted(name: string, run: ToolRun): ToolRun {
  if (run.exitCode === 0 || run.exitCode === 1)
    return run

  throw new Error(`${name} failed (exit ${run.exitCode})${explain(run)}`)
}

/**
 * Parse the JSON report of a tool that ran.
 *
 * @param name - Tool to name in the error
 * @param run - What running it produced
 * @returns The report, or null when a successful run printed nothing
 * @throws {Error} When the tool failed or printed something else
 */
export function readToolReport<T>(name: string, run: ToolRun): T | null {
  const report = parseToolJson<T>(requireCompleted(name, run).stdout)
  if (report === null && (run.exitCode !== 0 || run.stdout.trim()))
    throw new Error(`${name} printed no report${explain(run)}`)
  return report
}

/** The first thing a failed tool said, on one line. */
function explain(run: ToolRun): string {
  const line = `${run.stderr}\n${run.stdout}`.split('\n').map(text => text.trim()).find(Boolean)
  return line ? `: ${redact(line).slice(0, 200)}` : ''
}

/**
 * Map a tool's severity vocabulary onto buddy's.
 *
 * Everything a linter calls "style" lands on `nit`, so a formatting opinion
 * cannot outrank a correctness finding in the review's ordering.
 *
 * @param level - The tool's own severity word
 * @returns The corresponding review severity
 */
export function mapSeverity(level: string | number | undefined): FindingSeverity {
  const normalized = String(level ?? '').toLowerCase()

  switch (normalized) {
    case 'error':
    case 'fatal':
    case '2':
      return 'major'
    case 'warning':
    case 'warn':
    case '1':
      return 'minor'
    default:
      return 'nit'
  }
}

/**
 * Parse JSON a tool wrote to stdout.
 *
 * Tools sometimes print a banner or a Node deprecation notice like
 * `(node:1234) [DEP0040] ...` before their JSON, so we try candidate JSON
 * start offsets (preferring line starts) rather than assuming the first `[`
 * or `{` in stdout is the payload.
 *
 * @param stdout - Raw tool output
 * @returns The parsed value, or null when there is no usable JSON
 */
export function parseToolJson<T>(stdout: string): T | null {
  const trimmed = stdout.trim()
  if (!trimmed)
    return null

  // Fast path: stdout is pure JSON.
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed) as T
    }
    catch {
      // Fall through to offset search.
    }
  }

  const candidates: number[] = []
  for (const match of stdout.matchAll(/(?:^|\n)[ \t]*([[{])/g)) {
    const idx = match.index! + match[0].length - 1
    candidates.push(idx)
  }

  for (const start of candidates) {
    try {
      return JSON.parse(stdout.slice(start)) as T
    }
    catch {
      // Keep scanning for the actual JSON payload.
    }
  }

  // Final fallback: scan any remaining `[` or `{` positions.
  const tried = new Set(candidates)
  for (let i = 0; i < stdout.length; i++) {
    const ch = stdout[i]
    if ((ch === '{' || ch === '[') && !tried.has(i)) {
      try {
        return JSON.parse(stdout.slice(i)) as T
      }
      catch {}
    }
  }

  return null
}

/** Normalize a tool's path back to repository-relative. */
export function relativize(filePath: string, root: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  if (!isAbsolute(filePath) && !normalized.startsWith('/'))
    return normalized.replace(/^\.\//, '')

  const resolvedRoot = resolve(root)
  const resolvedFile = resolve(resolvedRoot, filePath)
  let rel = relative(resolvedRoot, resolvedFile).replaceAll('\\', '/')

  // Handle macOS /var -> /private/var symlink mismatch between root and tool output.
  if (rel.startsWith('..')) {
    try {
      const realRoot = realpathSync(resolvedRoot)
      const realFile = realpathSync(resolvedFile)
      const realRel = relative(realRoot, realFile).replaceAll('\\', '/')
      if (!realRel.startsWith('..'))
        rel = realRel
    }
    catch {}
  }

  return rel.replace(/^\.\//, '')
}

/**
 * Whether a command exists on this runner.
 *
 * Shared by external-tool analyzers so each does not reimplement the probe.
 *
 * @param command - Executable name
 * @returns Whether the command can be resolved on PATH
 */
export async function commandExists(command: string): Promise<boolean> {
  try {
    return Bun.which(command, { PATH: process.env.PATH ?? '' }) !== null
  }
  catch {
    return false
  }
}
