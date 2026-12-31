import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import process from 'node:process'

/** Sockets that hand out control over the machine, or run programs outside. */
const CONTROL_SOCKETS = [
  '/run/user',
  '/run/dbus',
  '/run/docker.sock',
  '/run/containerd',
  '/run/crio',
  '/run/podman',
  '/run/snapd.socket',
]

/** Files and directories in a home directory that hold credentials. */
const CREDENTIAL_PATHS = [
  '.aws',
  '.azure',
  '.bundle/config',
  '.bunfig.toml',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.claude',
  '.claude.json',
  '.codex',
  '.composer/auth.json',
  '.config/composer/auth.json',
  '.config/gcloud',
  '.config/gh',
  '.config/git/credentials',
  '.config/glab-cli',
  '.config/op',
  '.config/pip',
  '.config/pnpm',
  '.config/pypoetry',
  '.docker/config.json',
  '.gem/credentials',
  '.git-credentials',
  '.gnupg',
  '.gradle/gradle.properties',
  '.huggingface',
  '.kube',
  '.local/share/uv/credentials',
  '.m2/settings-security.xml',
  '.m2/settings.xml',
  '.netrc',
  '.npmrc',
  '.nuget/NuGet',
  '.pip',
  '.pypirc',
  '.ssh',
  '.terraform.d/credentials.tfrc.json',
  '.vault-token',
  '.yarnrc.yml',
]

/** Variables that say where a credential is kept instead of the usual place. */
const CREDENTIAL_LOCATIONS = [
  'AWS_SHARED_CREDENTIALS_FILE',
  'AZURE_CONFIG_DIR',
  'CLAUDE_CONFIG_DIR',
  'CLOUDSDK_CONFIG',
  'CODEX_HOME',
  'COMPOSER_AUTH_FILE',
  'DOCKER_CONFIG',
  'GH_CONFIG_DIR',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'KUBECONFIG',
  'NETRC',
  'NPM_CONFIG_USERCONFIG',
  'npm_config_userconfig',
  'PIP_CONFIG_FILE',
]

/** Inputs to a command run on the agent's behalf. */
export interface CommandOptions {
  /** Directory the command works in, and the only one it can change */
  workspace: string
  /** Wall-clock ceiling; everything the command started is killed at it */
  timeoutMs: number
  /** The command's whole environment */
  env: Record<string, string>
  /** Cap on the bytes kept per output stream */
  maxOutputBytes: number
  /** Run even where the command cannot be kept away from Buddy's credentials */
  allowUnisolated?: boolean
}

/** What a command did. */
export interface CommandResult {
  exitCode: number
  stdout: string
  stderr: string
  /** Whether output beyond the cap was dropped */
  truncated: boolean
  timedOut: boolean
}

/** Raised instead of running a command that could reach Buddy's credentials. */
export class IsolationUnavailableError extends Error {
  constructor(reason: string) {
    super(
      `Commands cannot be isolated from Buddy's credentials here: ${reason}. `
      + 'Set ai.allowUnisolatedCommands to run them anyway.',
    )
    this.name = 'IsolationUnavailableError'
  }
}

/** How the namespaces a command runs in are created. */
type Privilege = 'root' | 'sudo' | 'user-namespace'

/**
 * Run a command the agent asked for, or that runs code the agent wrote.
 *
 * Filtering its environment is not enough: a process can read the environment
 * another one of the same user was started with, and Buddy's holds its keys.
 * On Linux the command therefore gets its own view of the system, where:
 *
 * - no process outside the command exists;
 * - credential files, container sockets and tokens in git's config are gone;
 * - only the workspace can be changed. The home and temporary directories are
 *   throwaway copies, and the repository's `.git` is read-only, so nothing the
 *   command leaves behind is run later by Buddy or by the next workflow step.
 *
 * macOS lets any process read the environment of others of the same user and
 * has no way to prevent it, so there the caller has to allow the command.
 *
 * @param cmd - Program and arguments
 * @param options - Workspace, limits and environment
 * @returns The command's output and how it ended
 * @throws {IsolationUnavailableError} When the command cannot be isolated and
 * `allowUnisolated` is not set. The command has not run.
 */
export async function runIsolated(cmd: string[], options: CommandOptions): Promise<CommandResult> {
  if (options.allowUnisolated)
    return execute(cmd, options, { cwd: options.workspace, env: options.env })
  if (process.platform !== 'linux')
    throw new IsolationUnavailableError(`${process.platform} lets every process read the environment of others`)

  dropWorkspaceFromPath(options.workspace)

  const failures: string[] = []
  const candidates: Privilege[] = process.getuid?.() === 0 ? ['root'] : ['sudo', 'user-namespace']
  for (const privilege of candidates) {
    const outcome = await runInNamespaces(cmd, options, privilege)
    if ('result' in outcome)
      return outcome.result
    failures.push(`${privilege}: ${outcome.failure}`)
  }
  throw new IsolationUnavailableError(failures.join('; '))
}

/**
 * Keep Buddy from running programs out of the workspace.
 *
 * `bunx` puts `node_modules/.bin` first on the PATH, where a command could
 * leave a `git` for Buddy to run with its own environment.
 */
function dropWorkspaceFromPath(workspace: string): void {
  process.env.PATH = (process.env.PATH ?? '')
    .split(':')
    .filter(entry => isAbsolute(entry) && !isWithin(workspace, entry))
    .join(':')
}

export function isWithin(parent: string, path: string): boolean {
  const from = relative(parent, path)
  return from === '' || (!from.startsWith('..') && !isAbsolute(from))
}

/** Run in fresh namespaces, reporting when they could not be set up. */
async function runInNamespaces(
  cmd: string[],
  options: CommandOptions,
  privilege: Privilege,
): Promise<{ result: CommandResult } | { failure: string }> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'buddy-command-')))
  try {
    const setup = await setupScript(cmd, options, privilege, scratch)
    const launcher = [
      ...(privilege === 'sudo' ? ['sudo', '-n', '--'] : []),
      // Buddy may not signal processes sudo started, so the limit is enforced
      // on their side. Killing unshare takes the whole PID namespace with it.
      'timeout',
      '--signal=KILL',
      String(Math.ceil(options.timeoutMs / 1000)),
      'unshare',
      ...(privilege === 'user-namespace' ? ['--user', '--map-root-user'] : []),
      '--mount',
      '--ipc',
      '--pid',
      '--fork',
      '--kill-child',
      '--mount-proc',
      'sh',
      '-c',
      setup,
    ]

    const result = await execute(launcher, options, { cwd: '/', env: { PATH: systemPath(), LC_ALL: 'C' } })
    // Written as the last step of the setup, so its absence means the command
    // was never started.
    if (!(await Bun.file(join(scratch, 'ready')).exists()))
      return { failure: result.stderr.trim().split('\n').at(-1) || `setup exited with ${result.exitCode}` }
    return { result }
  }
  catch (error) {
    // The launcher itself is missing.
    return { failure: error instanceof Error ? error.message : String(error) }
  }
  finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

/** Where the setup's own tools live, whatever the user's PATH says. */
function systemPath(): string {
  return ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].join(':')
}

/** A path the command sees, and what it is made of. */
interface CleanedConfig {
  /** The config file git reads */
  path: string
  /** Copy of it without credentials */
  copy: string
}

/**
 * The script that builds the command's view of the system and then runs it.
 *
 * It has full privileges inside the new namespaces and gives up all of them for
 * the command. A step that fails ends it before the command starts.
 */
async function setupScript(
  cmd: string[],
  options: CommandOptions,
  privilege: Privilege,
  scratch: string,
): Promise<string> {
  const workspace = await realpath(options.workspace)
  const home = await realpath(options.env.HOME || homedir()).catch(() => null)
  const temporary = await existing(['/tmp', '/var/tmp', tmpdir()])
  const gitDirs = await gitDirectories(workspace)
  const readOnly = [...gitDirs, ...ownInstallIn(workspace)]
  const outside = gitDirs.filter(path => !isWithin(workspace, path))
  const hidden = await existing([
    ...(home ? CREDENTIAL_PATHS.map(path => join(home, path)) : []),
    ...CREDENTIAL_LOCATIONS.flatMap(name => (process.env[name] ?? '').split(':')).filter(isAbsolute),
    // Where google-github-actions/auth leaves them: in the checkout.
    ...new Bun.Glob('gha-creds-*.json').scanSync({ cwd: workspace, dot: true, absolute: true }),
    ...CONTROL_SOCKETS,
    ...(process.env.DOCKER_HOST?.startsWith('unix://') ? [process.env.DOCKER_HOST.slice('unix://'.length)] : []),
  ])
  const cleaned = await cleanGitConfigs(workspace, scratch)

  // The temporary directories are replaced by an empty one, so whatever has to
  // stay reachable inside them needs somewhere to be mounted.
  const emptied = join(scratch, 'tmp')
  await mkdir(emptied)
  const isTemporary = (path: string): boolean => temporary.some(parent => isWithin(parent, path))
  for (const path of [workspace, ...outside, ...(home ? [home] : [])]) {
    for (const parent of temporary.filter(candidate => isWithin(candidate, path)))
      await mkdir(join(emptied, relative(parent, path)), { recursive: true })
  }

  // An overlay cannot replace a directory that is itself part of the workspace.
  const overlaid = home && !isTemporary(home) && !isWithin(workspace, home) && dirname(home) !== home ? home : null

  const stage = ['/mnt', '/media', '/srv'].find(path =>
    existsSync(path) && ![workspace, home, scratch, ...outside].some(other => other && isWithin(path, other)))
  if (!stage)
    throw new Error('no directory to prepare the mounts in')

  const owner = `${process.getuid!()}:${process.getgid!()}`
  const drop = [
    'setpriv',
    ...(privilege === 'sudo' ? [`--reuid=${process.getuid!()}`, `--regid=${process.getgid!()}`] : []),
    // A group such as `docker` is as good as root. A user namespace cannot drop
    // groups, which is one reason the sockets are hidden as well.
    ...(privilege === 'user-namespace' ? [] : ['--clear-groups']),
    '--no-new-privs',
    '--bounding-set=-all',
    '--inh-caps=-all',
  ]
  const environment = Object.entries({ ...options.env, PWD: workspace }).map(([name, value]) => `${name}=${value}`)
  const overlayOptions = (home: string): string =>
    `lowerdir=${home},upperdir=${stage}/home,workdir=${stage}/work${privilege === 'user-namespace' ? ',userxattr' : ''}`

  return `set -eu
exec 9> ${quote(join(scratch, 'ready'))}

# Make a mount writable or not, keeping its other flags: the kernel refuses to
# drop the ones a user namespace inherited.
access() {
  flags=$(findmnt -n -o VFS-OPTIONS -M "$2" | tail -n 1 | tr ',' '\\n' | grep -vx 'r[ow]' | paste -s -d , -)
  mount -o "remount,bind,$1\${flags:+,$flags}" "$2"
}
hide() {
  if [ -d "$1" ]; then mount -t tmpfs -o ro,mode=755 tmpfs "$1"
  elif [ -e "$1" ]; then mount --bind /dev/null "$1"
  fi
}

# Everything becomes read-only first. That can fail for a mount hidden beneath
# another one, which the command cannot reach either; the paths that matter are
# checked at the end.
cat /proc/self/mountinfo | while read -r _ _ _ _ target options _; do
  case "$options" in ro|ro,*) continue ;; esac
  access ro "$(printf '%b' "$(printf '%s' "$target" | sed 's/\\\\/\\\\0/g')")" 2> /dev/null || true
done

# Collect what is needed from the directories that are about to be replaced.
mount -t tmpfs -o mode=755 tmpfs ${quote(stage)}
mkdir ${[`${stage}/home`, `${stage}/work`, `${stage}/scratch`].map(quote).join(' ')}
mount --bind ${quote(scratch)} ${quote(`${stage}/scratch`)}
access rw ${quote(`${stage}/scratch`)}
${[workspace, ...outside].map((path, index) => `mkdir ${quote(`${stage}/${index}`)}
mount --bind ${quote(path)} ${quote(`${stage}/${index}`)}`).join('\n')}

${overlaid
  ? `${privilege === 'user-namespace' ? '' : `chown ${owner} ${quote(`${stage}/home`)}\n`}mount -t overlay -o ${quote(overlayOptions(overlaid))} overlay ${quote(overlaid)}`
  : ''}
${temporary.map(path => `mount --bind ${quote(`${stage}/scratch/tmp`)} ${quote(path)}`).join('\n')}
if [ -d /dev/shm ]; then mount -t tmpfs -o mode=1777 tmpfs /dev/shm; fi

${[workspace, ...outside].map((path, index) => `mount --bind ${quote(`${stage}/${index}`)} ${quote(path)}`).join('\n')}
access rw ${quote(workspace)}
${readOnly.map(path => `mount --bind ${quote(path)} ${quote(path)}
access ro ${quote(path)}`).join('\n')}
${hidden.map(path => `hide ${quote(path)}`).join('\n')}
${cleaned.map(({ path, copy }) => `if [ -e ${quote(path)} ]; then mount --bind ${quote(`${stage}/scratch/${relative(scratch, copy)}`)} ${quote(path)}; fi`).join('\n')}
umount -R -l ${quote(stage)}

as_command() { ${drop.map(quote).join(' ')} "$@"; }
[ "$$" -eq 1 ]
as_command sh -c 'for path in "$@"; do if [ -w "$path" ]; then echo "$path is still writable" >&2; exit 1; fi; done' check /usr ${readOnly.map(quote).join(' ')}

cd ${quote(workspace)}
echo ready >&9
exec 9>&-
status=0
as_command env -i ${[...environment, ...cmd].map(quote).join(' ')} || status=$?
exit "$status"
`
}

function quote(value: string): string {
  return `'${value.replaceAll('\'', '\'\\\'\'')}'`
}

/** The real paths of those that exist, without repeats. */
async function existing(paths: string[]): Promise<string[]> {
  const resolved = await Promise.all(paths.map(path => realpath(path).catch(() => null)))
  return [...new Set(resolved.filter(path => path !== null))]
}

/** Run git in the workspace, or `null` when it is not a repository. */
async function git(workspace: string, ...args: string[]): Promise<string | null> {
  const proc = Bun.spawn(['git', ...args], { cwd: workspace, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
  const [output, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  return exitCode === 0 ? output : null
}

/** Where git keeps the repository: twice for a worktree, else once. */
async function gitDirectories(workspace: string): Promise<string[]> {
  const output = await git(workspace, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir')
  return existing(output?.trim().split('\n') ?? [])
}

/** The directory Buddy runs from, when it is installed in the workspace. */
export function ownInstallIn(workspace: string): string[] {
  let directory = import.meta.dir
  while (!existsSync(join(directory, 'package.json')) && dirname(directory) !== directory)
    directory = dirname(directory)
  return directory !== workspace && isWithin(workspace, directory) ? [directory] : []
}

/** Whether a git setting carries a credential, or says where to get one. */
function isCredentialSetting(key: string, value: string): boolean {
  return /^http\..*(?:extraheader|cookiefile|sslkey)$|^credential\./i.test(key)
    || /^[a-z][a-z+.-]*:\/\/[^/@]+@/i.test(value)
    || /^url\.[a-z+.-]+:\/\/[^/@]+@/i.test(key)
}

/**
 * Copy every git config file that holds a credential, without it.
 *
 * `actions/checkout` leaves the job's token in one of them.
 */
async function cleanGitConfigs(workspace: string, scratch: string): Promise<CleanedConfig[]> {
  const listing = await git(workspace, 'config', '--list', '--show-origin', '--null') ?? ''
  const fields = listing.split('\0')
  const byFile = new Map<string, Set<string>>()
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const origin = fields[index]!
    const [key = '', ...value] = fields[index + 1]!.split('\n')
    if (!origin.startsWith('file:') || !isCredentialSetting(key, value.join('\n')))
      continue
    const path = await realpath(resolve(workspace, origin.slice('file:'.length)))
    byFile.set(path, (byFile.get(path) ?? new Set()).add(key))
  }

  return Promise.all([...byFile].map(async ([path, keys], index) => {
    const copy = join(scratch, `gitconfig-${index}`)
    await Bun.write(copy, await readFile(path))
    for (const key of keys) {
      if (await git(workspace, 'config', '--file', copy, '--unset-all', key) === null)
        throw new Error(`could not remove ${key} from a copy of ${path}`)
    }
    return { path, copy }
  }))
}

/** Process groups to take down with Buddy. */
const running = new Set<number>()

function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  }
  catch {
    // Already gone, or started by sudo, which `timeout` takes care of.
  }
}

/** A command in its own group misses the terminal's Ctrl-C, so pass it on. */
function forwardSignal(signal: NodeJS.Signals): void {
  for (const pid of running)
    killGroup(pid)
  process.off(signal, forwardSignal)
  process.kill(process.pid, signal)
}

/** Run a program in its own process group, and leave nothing of it behind. */
async function execute(
  cmd: string[],
  limits: Pick<CommandOptions, 'timeoutMs' | 'maxOutputBytes'>,
  spawn: { cwd: string, env: Record<string, string> },
): Promise<CommandResult> {
  const proc = Bun.spawn(cmd, { ...spawn, detached: true, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
  if (running.size === 0) {
    process.on('SIGINT', forwardSignal)
    process.on('SIGTERM', forwardSignal)
  }
  running.add(proc.pid)

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killGroup(proc.pid)
  }, limits.timeoutMs)

  // Something left in the background holds the output open. Its group is killed
  // with the command, and one that left the group is not waited for.
  const ended = proc.exited.then(() => {
    killGroup(proc.pid)
    return Bun.sleep(OUTPUT_GRACE_MS)
  })

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBounded(proc.stdout, limits.maxOutputBytes, ended),
      readBounded(proc.stderr, limits.maxOutputBytes, ended),
      proc.exited,
    ])
    return { exitCode, stdout: stdout.text, stderr: stderr.text, truncated: stdout.truncated || stderr.truncated, timedOut }
  }
  finally {
    clearTimeout(timer)
    running.delete(proc.pid)
    if (running.size === 0) {
      process.off('SIGINT', forwardSignal)
      process.off('SIGTERM', forwardSignal)
    }
  }
}

/** How long output may keep coming once the command itself has ended. */
const OUTPUT_GRACE_MS = 500

/** Read a stream to its end or until `ended`, keeping `maxBytes` in all from its start and its end. */
async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  ended: Promise<void>,
): Promise<{ text: string, truncated: boolean }> {
  const headBytes = Math.floor(maxBytes / 3)
  const head: Uint8Array[] = []
  const tail: Uint8Array[] = []
  let inHead = 0
  let inTail = 0
  let dropped = 0
  const reader = stream.getReader()
  const stop = ended.then(() => null)

  while (true) {
    const next = await Promise.race([reader.read(), stop])
    if (!next?.value) {
      if (!next)
        await reader.cancel().catch(() => {})
      break
    }
    const first = next.value.subarray(0, headBytes - inHead)
    const rest = next.value.subarray(first.length)
    head.push(first)
    inHead += first.length
    tail.push(rest)
    inTail += rest.length
    while (inTail > maxBytes - headBytes) {
      const excess = inTail - (maxBytes - headBytes)
      const oldest = tail[0]!
      if (oldest.length <= excess)
        tail.shift()
      else
        tail[0] = oldest.subarray(excess)
      const removed = Math.min(oldest.length, excess)
      inTail -= removed
      dropped += removed
    }
  }

  const parts = dropped > 0 ? [...head, Buffer.from(`\n[… ${dropped} bytes left out …]\n`), ...tail] : [...head, ...tail]
  return { text: Buffer.concat(parts).toString('utf8'), truncated: dropped > 0 }
}
