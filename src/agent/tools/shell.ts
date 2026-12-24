import type { AgentTool, AgentToolOutput } from '../types'
import process from 'node:process'
import { redact } from '../../ai/redact'
import { runIsolated } from '../sandbox'

/** Wall-clock ceiling for a single command. */
const DEFAULT_TIMEOUT_MS = 120_000

/** Hard upper bound on model-requested timeouts (5 minutes). */
const MAX_TIMEOUT_MS = 300_000

/** Cap on captured output, so one command cannot fill the context window. */
const MAX_OUTPUT_CHARS = 30_000

/** Cap on bytes buffered per stream to prevent OOM on runaway commands. */
const MAX_STREAM_BYTES = MAX_OUTPUT_CHARS * 4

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
 * Run a shell command inside the workspace, isolated from Buddy itself.
 *
 * The command itself is model-supplied and is not parsed or allowlisted — the
 * containment boundary is what {@link runIsolated} lets it see and change, and
 * the timeout, not the command text. Only modes that grant the `shell` tier get
 * this tool at all.
 */
export const shellTool: AgentTool = {
  name: 'run_command',
  tier: 'shell',
  description:
    'Run a shell command in the repository. The environment is stripped of credentials, '
    + 'so commands cannot authenticate to external services. Only files in the repository '
    + 'can be changed, and .git is read-only.',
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

    try {
      const result = await runIsolated(['sh', '-c', command], {
        workspace: context.workspace,
        timeoutMs: timeout,
        env: buildShellEnv(),
        maxOutputBytes: MAX_STREAM_BYTES,
        ...(context.allowUnisolatedCommands ? { allowUnisolated: true } : {}),
      })

      const combined = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
      const output = result.truncated || combined.length > MAX_OUTPUT_CHARS
        ? `${combined.slice(0, MAX_OUTPUT_CHARS)}\n\n[output truncated]`
        : combined
      const timeoutNote = result.timedOut ? `\n\n[command timed out after ${timeout}ms]` : ''

      return {
        // Command output can contain anything the command printed, including a
        // credential the command itself echoed.
        content: `exit code ${result.exitCode}\n\n${redact(output) || '(no output)'}${timeoutNote}`,
        isError: result.timedOut || result.exitCode !== 0,
      }
    }
    catch (error) {
      return { content: `Command failed: ${redact(error instanceof Error ? error.message : String(error))}`, isError: true }
    }
  },
}
