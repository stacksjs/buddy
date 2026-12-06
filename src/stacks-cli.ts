import { existsSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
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
  if (first === 'projects' || first.startsWith('projects:') || first.startsWith('daemon:') || first === 'dashboard')
    return true
  for (const arg of args) {
    if (arg === '--')
      break
    if (arg === '--project' || arg.startsWith('--project='))
      return true
  }
  return false
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  }
  catch {
    return false
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  }
  catch {
    return false
  }
}

interface LocalStacksMatch {
  entry: string
  projectRoot: string
}

function findLocalStacksMatch(cwd: string = process.cwd()): LocalStacksMatch | null {
  let current = resolve(cwd)
  for (;;) {
    for (const candidate of LOCAL_STACKS_ENTRIES) {
      const fullPath = join(current, candidate)
      if (isFile(fullPath))
        return { entry: fullPath, projectRoot: current }
    }
    // Stop at repository boundaries so a non-Stacks repo nested under a folder
    // with an unrelated `node_modules/@stacksjs/buddy` never runs the wrong CLI.
    if (existsSync(join(current, '.git')))
      return null
    const parent = dirname(current)
    if (parent === current)
      return null
    current = parent
  }
}

/**
 * Locate the Stacks Buddy CLI entrypoint installed inside the nearest ancestor
 * project, matching Stacks' own `./buddy` launcher resolution order.
 */
export function findLocalStacksCli(cwd: string = process.cwd()): string | null {
  return findLocalStacksMatch(cwd)?.entry ?? null
}

export function stacksArgs(args: string[]): string[] | undefined {
  if (args[0] === 'stacks' && args.length > 1)
    return args.slice(1)
}

export interface StacksRuntimeOptions {
  cwd?: string
  env?: Record<string, string | undefined>
}

function needsDevelopmentCondition(projectRoot: string): boolean {
  if (!isDir(join(projectRoot, 'storage/framework/core')))
    return false
  return isFile(join(projectRoot, 'node_modules/@stacksjs/env/src/index.ts'))
    || isFile(join(projectRoot, 'pantry/@stacksjs/env/src/index.ts'))
}

function buildLocalStacksEnv(
  projectRoot: string,
  baseEnv: Record<string, string | undefined>,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined)
      next[k] = v
  }

  const pantryDir = join(projectRoot, 'pantry')
  if (isDir(pantryDir)) {
    const nodeModulesDir = join(projectRoot, 'node_modules')
    const nodePathParts = [
      ...(isDir(nodeModulesDir) ? [nodeModulesDir] : []),
      pantryDir,
      ...(next.NODE_PATH ? [next.NODE_PATH] : []),
    ]
    next.NODE_PATH = nodePathParts.join(delimiter)

    const pantryBin = join(pantryDir, '.bin')
    if (isDir(pantryBin))
      next.PATH = next.PATH ? `${pantryBin}${delimiter}${next.PATH}` : pantryBin
  }

  return next
}

export function stacksRuntimeCommand(bun: string, args: string[], options?: StacksRuntimeOptions): string[] {
  const env = options?.env ?? process.env
  let version = stacksRuntimeVersion
  let explicitRuntime = false

  // Parse explicit `--runtime` BEFORE checking `BUDDY_STACKS_RUNTIME` so a CLI
  // flag can always override a stale or invalid environment variable.
  if (args[0] === '--runtime' || args[0]?.startsWith('--runtime=')) {
    const attached = args[0].startsWith('--runtime=')
    const selected = attached ? args[0].slice('--runtime='.length) : args[1]
    if (!selected || !VERSION_PATTERN.test(selected))
      throw new Error(`--runtime requires an exact Stacks version, such as ${stacksRuntimeVersion}.`)
    version = selected
    explicitRuntime = true
    args = args.slice(attached ? 1 : 2)
  }
  else {
    const envRuntime = env.BUDDY_STACKS_RUNTIME?.trim()
    if (envRuntime) {
      if (!VERSION_PATTERN.test(envRuntime))
        throw new Error(`BUDDY_STACKS_RUNTIME requires an exact Stacks version, such as ${stacksRuntimeVersion}.`)
      version = envRuntime
      explicitRuntime = true
    }
  }

  // Inside a Stacks project checkout, prefer its installed Stacks CLI directly
  // for project commands so offline runs work without `bun x` network lookups.
  if (!explicitRuntime && !isMachineCommand(args) && options?.cwd) {
    const local = findLocalStacksMatch(options.cwd)
    if (local) {
      return needsDevelopmentCondition(local.projectRoot)
        ? [bun, '--conditions', 'development', local.entry, ...args]
        : [bun, local.entry, ...args]
    }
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
    const cwd = process.cwd()
    const command = stacksRuntimeCommand(bun, args, { cwd, env: process.env })
    const local = command[1] !== 'x' ? findLocalStacksMatch(cwd) : null
    const runtimeEnv = local
      ? buildLocalStacksEnv(local.projectRoot, process.env)
      : (process.env as Record<string, string>)

    if (typeof process.execve === 'function')
      process.execve(bun, command, runtimeEnv)

    const child = Bun.spawnSync(command, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', env: runtimeEnv })
    if (child.signalCode) {
      const sigNum = child.signalCode === 'SIGINT' ? 2 : child.signalCode === 'SIGTERM' ? 15 : 1
      process.exit(128 + sigNum)
    }
    process.exit(child.exitCode ?? 1)
  }
  catch (error) {
    process.stderr.write(`[buddy stacks] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
