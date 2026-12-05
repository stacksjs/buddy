import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'

// Buddy's machine commands use this tested release. Project commands are
// handed off by Stacks to the runtime installed in the selected project.
export const stacksRuntimeVersion = '0.75.636'

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/

const LOCAL_STACKS_ENTRIES = [
  'storage/framework/core/buddy/src/cli.ts',
  'node_modules/@stacksjs/buddy/src/cli.ts',
  'node_modules/@stacksjs/buddy/dist/cli.js',
  'pantry/@stacksjs/buddy/src/cli.ts',
  'pantry/@stacksjs/buddy/dist/cli.js',
]

/** Commands managed at the machine level rather than a single local checkout. */
function isMachineCommand(args: string[]): boolean {
  const first = args[0] ?? ''
  if (first.startsWith('projects:') || first.startsWith('daemon:') || first === 'dashboard')
    return true
  return args.some(arg => arg === '--project' || arg.startsWith('--project='))
}

/**
 * Locate the Stacks Buddy CLI entrypoint installed inside the nearest ancestor
 * project, matching Stacks' own `./buddy` launcher resolution order.
 */
export function findLocalStacksCli(cwd: string = process.cwd()): string | null {
  let current = resolve(cwd)
  for (;;) {
    for (const candidate of LOCAL_STACKS_ENTRIES) {
      const fullPath = join(current, candidate)
      if (existsSync(fullPath))
        return fullPath
    }
    const parent = dirname(current)
    if (parent === current)
      return null
    current = parent
  }
}

export function stacksArgs(args: string[]): string[] | undefined {
  if (args[0] === 'stacks' && args.length > 1)
    return args.slice(1)
}

export interface StacksRuntimeOptions {
  cwd?: string
  env?: Record<string, string | undefined>
}

export function stacksRuntimeCommand(bun: string, args: string[], options?: StacksRuntimeOptions): string[] {
  const env = options?.env ?? process.env
  const envRuntime = env.BUDDY_STACKS_RUNTIME?.trim()
  let version = stacksRuntimeVersion
  let explicitRuntime = false

  if (envRuntime) {
    if (!VERSION_PATTERN.test(envRuntime))
      throw new Error(`BUDDY_STACKS_RUNTIME requires an exact Stacks version, such as ${stacksRuntimeVersion}.`)
    version = envRuntime
    explicitRuntime = true
  }

  if (args[0] === '--runtime' || args[0]?.startsWith('--runtime=')) {
    const attached = args[0].startsWith('--runtime=')
    const selected = attached ? args[0].slice('--runtime='.length) : args[1]
    if (!selected || !VERSION_PATTERN.test(selected))
      throw new Error(`--runtime requires an exact Stacks version, such as ${stacksRuntimeVersion}.`)
    version = selected
    explicitRuntime = true
    args = args.slice(attached ? 1 : 2)
  }

  // Inside a Stacks project checkout, prefer its installed Stacks CLI directly
  // for project commands so offline runs work without `bun x` network lookups.
  if (!explicitRuntime && !isMachineCommand(args) && options?.cwd) {
    const localEntry = findLocalStacksCli(options.cwd)
    if (localEntry)
      return [bun, localEntry, ...args]
  }

  const emptyEnvFile = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return [bun, 'x', `--env-file=${emptyEnvFile}`, '--package', `@stacksjs/buddy@${version}`, 'stacks', ...args]
}

/** Use the project's local Stacks runtime when available, or Bun's shared package cache. */
export function runStacks(args: string[]): never {
  const execBase = basename(process.execPath).toLowerCase()
  const fallbackBun = (execBase === 'bun' || execBase === 'bun.exe') ? process.execPath : null
  const bun = Bun.which('bun') ?? fallbackBun
  if (!bun) {
    process.stderr.write('Buddy needs Bun on PATH to run Stacks commands. Install it from https://bun.sh.\n')
    process.exit(1)
  }

  try {
    const command = stacksRuntimeCommand(bun, args, { cwd: process.cwd(), env: process.env })
    if (typeof process.execve === 'function')
      process.execve(bun, command, process.env as Record<string, string>)

    const child = Bun.spawnSync(command, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
    process.exit(child.exitCode ?? 1)
  }
  catch (error) {
    process.stderr.write(`[buddy stacks] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
