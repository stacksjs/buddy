import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import process from 'node:process'

// Buddy's machine commands use this tested release. Project commands are
// handed off by Stacks to the runtime installed in the selected project.
export const stacksRuntimeVersion: string = '0.76.19'

export type StacksGenerationTask = 'imports' | 'migrations' | 'types'

const STACKS_GENERATION_TASKS: readonly StacksGenerationTask[] = ['imports', 'migrations', 'types']

export interface StacksGenerationConfigSummary {
  enabled: boolean
  tasks: StacksGenerationTask[]
  autoCommit: boolean
  commitApproval: boolean
}

export interface StacksDaemonState {
  pid: number
  protocol: number
  startedAt: string
}

export interface StacksGenerationProjectStatus {
  path: string
  tasks: StacksGenerationTask[]
  autoCommit: boolean
  commitApproval: boolean
}

export interface StacksDaemonStatus extends StacksDaemonState {
  dashboards: Array<{ name: string, path: string, url: string, state: string, startedAt: string }>
  generation?: {
    watched: number
    queued: number
    running: string | null
    projects?: StacksGenerationProjectStatus[]
    failures: Array<{ path: string, error: string }>
    approvals: Array<{ path: string, files: number }>
  }
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/

const LOCAL_STACKS_ENTRIES = [
  'storage/framework/core/buddy/src/cli.ts',
  'node_modules/@stacksjs/buddy/src/cli.ts',
  'node_modules/@stacksjs/buddy/dist/cli.js',
  'pantry/@stacksjs/buddy/src/cli.ts',
  'pantry/@stacksjs/buddy/dist/cli.js',
]

/** Commands managed at the machine level rather than a single local checkout. */
export function isMachineCommand(args: string[]): boolean {
  const first = args[0] ?? ''
  if (
    first === 'projects'
    || first.startsWith('projects:')
    || first === 'daemon'
    || first.startsWith('daemon:')
    || first === 'dashboard'
    || first === 'admin'
    || first === 'tray'
  ) {
    return true
  }
  for (const arg of args) {
    if (arg === '--')
      break
    if (arg === '--project' || arg.startsWith('--project='))
      return true
  }
  return false
}

/** Resolve the Stacks home directory (`STACKS_HOME` or `~/.stacks`). */
export function stacksHomeDir(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.STACKS_HOME?.trim()
  return explicit ? resolve(explicit) : join(homedir(), '.stacks')
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0)
    return false
  try {
    process.kill(pid, 0)
    return true
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Read `config/buddy.json`'s Stacks background-generation policy without
 * executing project code. Returns `null` when absent or disabled.
 */
export function readStacksGenerationConfig(projectRoot: string): StacksGenerationConfigSummary | null {
  const file = join(projectRoot, 'config', 'buddy.json')
  if (!isFile(file))
    return null

  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      generation?: {
        enabled?: boolean
        autoCommit?: boolean
        commitApproval?: boolean
        imports?: boolean
        migrations?: boolean
        types?: boolean
      }
    }
    const generation = parsed?.generation
    if (generation?.enabled !== true)
      return null

    const tasks = STACKS_GENERATION_TASKS.filter(task => generation[task] !== false)
    if (tasks.length === 0)
      return null

    const commitApproval = generation.commitApproval === true
    return {
      enabled: true,
      tasks,
      autoCommit: generation.autoCommit === true && !commitApproval,
      commitApproval,
    }
  }
  catch {
    return null
  }
}

/** Read the active Stacks background daemon state if its process is alive. */
export function readStacksDaemonState(env: Record<string, string | undefined> = process.env): StacksDaemonState | null {
  const stateFile = join(stacksHomeDir(env), 'daemon', 'state.json')
  if (!isFile(stateFile))
    return null

  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<StacksDaemonState>
    if (typeof parsed.pid !== 'number' || typeof parsed.protocol !== 'number' || typeof parsed.startedAt !== 'string')
      return null
    return isProcessAlive(parsed.pid)
      ? { pid: parsed.pid, protocol: parsed.protocol, startedAt: parsed.startedAt }
      : null
  }
  catch {
    return null
  }
}

/** Query the running Stacks daemon over its Unix socket for live watcher status. */
export async function fetchStacksDaemonStatus(
  env: Record<string, string | undefined> = process.env,
): Promise<StacksDaemonStatus | null> {
  if (!readStacksDaemonState(env))
    return null

  const socket = join(stacksHomeDir(env), 'daemon', 'buddy.sock')
  try {
    const response = await fetch('http://buddy/status', {
      unix: socket,
      method: 'GET',
      signal: AbortSignal.timeout(2_000),
    } as RequestInit)
    if (!response.ok)
      return null
    return await response.json() as StacksDaemonStatus
  }
  catch {
    return null
  }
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
