import type { AgentTool, AgentToolOutput } from '../types'
import process from 'node:process'
import { redact } from '../../ai/redact'

/** Wall-clock ceiling for a single command. */
const DEFAULT_TIMEOUT_MS = 120_000

/** Hard upper bound on model-requested timeouts (5 minutes). */
const MAX_TIMEOUT_MS = 300_000

/** Cap on captured output, so one command cannot fill the context window. */
const MAX_OUTPUT_CHARS = 30_000

/** Cap on bytes buffered per stream to prevent OOM on runaway commands. */
const MAX_STREAM_BYTES = MAX_OUTPUT_CHARS * 4

/** Read a subprocess stream up to `maxBytes`, draining/cancelling any remainder. */
async function readBoundedStream(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<{ text: string, truncated: boolean }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      if (!value)
        continue
      if (total < maxBytes) {
        const remaining = maxBytes - total
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
        total += Math.min(value.byteLength, remaining)
      }
      if (total >= maxBytes) {
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
    }
  }
  finally {
    reader.releaseLock()
  }

  return { text: Buffer.concat(chunks).toString('utf8'), truncated }
}

/**
 * Environment variables the sandboxed shell may see.
 *
 * An allowlist rather than a blocklist: a new secret-bearing variable added to
 * CI tomorrow is invisible to the agent by default, whereas a blocklist would
 * leak it until someone remembered to add a rule. Nothing here carries
 * credentials — these are the variables a build genuinely needs to run.
 */
export const SHELL_ENV_ALLOWLIST: string[] = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'SHELL',
  'USER',
  'NODE_ENV',
  'CI',
  'BUN_INSTALL',
  'XDG_CACHE_HOME',
]

/**
 * Patterns for variables that must never reach the shell, whatever the
 * allowlist says.
 *
 * A second layer purely so that widening the allowlist by mistake cannot
 * expose a credential.
 */
const SECRET_NAME_PATTERN = /_(?:TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|CREDENTIALS)$|^(?:GITHUB_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|NPM_TOKEN)$/i

/**
 * Build the environment a sandboxed command runs with.
 *
 * @param base - Environment to filter, defaulting to the current process
 * @param extraAllowed - Additional variable names the caller opted in to
 * @returns Only the allowed, non-secret variables
 * @example
 * ```ts
 * buildShellEnv({ PATH: '/usr/bin', GITHUB_TOKEN: 'ghp_x' })
 * // => { PATH: '/usr/bin' }
 * ```
 */
export function buildShellEnv(
  base: Record<string, string | undefined> = process.env,
  extraAllowed: string[] = [],
): Record<string, string> {
  const allowed = new Set([...SHELL_ENV_ALLOWLIST, ...extraAllowed])
  const env: Record<string, string> = {}

  for (const [name, value] of Object.entries(base)) {
    if (value === undefined)
      continue
    if (!allowed.has(name))
      continue
    // Even an explicitly allowed name is dropped when it looks like a secret.
    if (SECRET_NAME_PATTERN.test(name))
      continue

    env[name] = value
  }

  return env
}

/**
 * Run a shell command inside the workspace with a stripped environment.
 *
 * The command itself is model-supplied and is not parsed or allowlisted — the
 * containment boundary is the environment, the working directory, and the
 * timeout, not the command text. Only modes that grant the `shell` tier get
 * this tool at all.
 */
export const shellTool: AgentTool = {
  name: 'run_command',
  tier: 'shell',
  description:
    'Run a shell command in the repository. The environment is stripped of credentials, '
    + 'so commands cannot authenticate to external services.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Command to run, e.g. bun test' },
      timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds' },
    },
    required: ['command'],
  },

  async run(input, context): Promise<AgentToolOutput> {
    const command = String(input.command ?? '').trim()
    if (!command)
      return { content: 'No command supplied', isError: true }

    const requested = Number(input.timeoutMs)
    const timeout = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS
    context.log(`running: ${command}`)

    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false

    try {
      const proc = Bun.spawn(['sh', '-c', command], {
        cwd: context.workspace,
        env: { ...buildShellEnv(), PWD: context.workspace },
        stdout: 'pipe',
        stderr: 'pipe',
      })

      timer = setTimeout(() => {
        timedOut = true
        proc.kill('SIGTERM')
        killTimer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          }
          catch {
            // Process already exited.
          }
        }, 2_000)
      }, timeout)

      const [stdoutResult, stderrResult, exitCode] = await Promise.all([
        readBoundedStream(proc.stdout, MAX_STREAM_BYTES),
        readBoundedStream(proc.stderr, MAX_STREAM_BYTES),
        proc.exited,
      ])

      const combined = [stdoutResult.text, stderrResult.text].filter(Boolean).join('\n').trim()
      const truncated = stdoutResult.truncated || stderrResult.truncated || combined.length > MAX_OUTPUT_CHARS
      const output = truncated
        ? `${combined.slice(0, MAX_OUTPUT_CHARS)}\n\n[output truncated]`
        : combined
      const timeoutNote = timedOut ? `\n\n[command timed out after ${timeout}ms]` : ''

      return {
        // Command output can contain anything the command printed, including a
        // credential the command itself echoed.
        content: `exit code ${exitCode}\n\n${redact(output) || '(no output)'}${timeoutNote}`,
        isError: timedOut || exitCode !== 0,
      }
    }
    catch (error) {
      return { content: `Command failed: ${redact(String(error))}`, isError: true }
    }
    finally {
      if (timer)
        clearTimeout(timer)
      if (killTimer)
        clearTimeout(killTimer)
    }
  },
}
