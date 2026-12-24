import type { CommandOptions } from '../src/agent/sandbox'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { IsolationUnavailableError, runIsolated } from '../src/agent/sandbox'
import { verifyChanges } from '../src/agent/stacked'

let workspace: string

beforeEach(async () => {
  workspace = realpathSync(await mkdtemp(join(tmpdir(), 'buddy-sandbox-')))
})

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true })
})

function run(script: string, options: Partial<CommandOptions> = {}) {
  return runIsolated(['sh', '-c', script], {
    workspace,
    timeoutMs: 20_000,
    env: { PATH: process.env.PATH ?? '', HOME: homedir() },
    maxOutputBytes: 10_000,
    ...options,
  })
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

describe('running a command without isolation', () => {
  const allowUnisolated = true

  it('success case - reports output and exit code', async () => {
    expect(await run('echo out; echo err >&2; exit 3', { allowUnisolated })).toEqual({
      exitCode: 3,
      stdout: 'out\n',
      stderr: 'err\n',
      truncated: false,
      timedOut: false,
    })
  })

  it('failure case - a timeout takes child processes with it', async () => {
    const started = Date.now()
    const result = await run('sleep 30 & echo $!; wait', { allowUnisolated, timeoutMs: 300 })

    expect(result.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
    await Bun.sleep(50)
    expect(isRunning(Number(result.stdout))).toBe(false)
  })

  it('edge case - does not wait for what the command left in the background', async () => {
    const started = Date.now()
    const result = await run('sleep 30 & echo $!', { allowUnisolated })

    expect(result).toMatchObject({ exitCode: 0, timedOut: false })
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it('edge case - does not wait for what left the process group either', async () => {
    const script = `const p = Bun.spawn(['sleep', '8'], { detached: true, stdout: 'inherit' }); p.unref(); console.log(p.pid); await Bun.sleep(Number(process.argv[1] ?? 0)); process.exit(0)`
    await Bun.write(join(workspace, 'leave.ts'), script.replace('process.argv[1]', 'process.argv[2]'))
    const started = Date.now()
    const left = await run('bun leave.ts', { allowUnisolated })
    const late = await run('bun leave.ts 8000', { allowUnisolated, timeoutMs: 1_000 })

    try {
      expect(Date.now() - started).toBeLessThan(6_000)
      expect(left).toMatchObject({ exitCode: 0, timedOut: false })
      expect(late.timedOut).toBe(true)
      expect(isRunning(Number(late.stdout))).toBe(true)
    }
    finally {
      for (const { stdout } of [left, late])
        process.kill(Number(stdout), 'SIGKILL')
    }
  })

  it('edge case - keeps only the start and the end of endless output', async () => {
    const result = await run('echo first; head -c 500000 /dev/zero; echo last', { allowUnisolated })

    expect(result.stdout).toStartWith('first\n')
    expect(result.stdout).toEndWith('last\n')
    expect(result.stdout).toContain('[… 490011 bytes left out …]')
    expect(result.stdout.length).toBeLessThan(10_100)
    expect(result).toMatchObject({ exitCode: 0, truncated: true })
  })
})

describe.if(process.platform !== 'linux')('where commands cannot be isolated', () => {
  it('failure case - refuses without running the command', async () => {
    expect(run('touch ran')).rejects.toThrow(IsolationUnavailableError)
    expect(await readdir(workspace)).toEqual([])
  })

  it('failure case - says that the tests were not run, and why', async () => {
    const result = await verifyChanges(workspace, ['true'])

    expect(result).toMatchObject({ ran: false, passed: false })
    expect(result.blocked).toContain('ai.allowUnisolatedCommands')
  })
})

describe.if(process.platform === 'linux')('an isolated command', () => {
  const git = (...args: string[]) => Bun.spawnSync({ cmd: ['git', ...args], cwd: workspace })

  it('success case - changes the workspace as the same user', async () => {
    const result = await run('echo hello > file.txt; id -u; pwd; exit 4')

    expect(result).toMatchObject({ exitCode: 4, timedOut: false })
    expect(result.stdout.split('\n')[1]).toBe(workspace)
    expect(await Bun.file(join(workspace, 'file.txt')).text()).toBe('hello\n')
    await rm(join(workspace, 'file.txt'))
  })

  it('failure case - cannot read the environment of another process', async () => {
    const other = Bun.spawn(['sleep', '20'], { env: { PATH: process.env.PATH, PROBE: 'buddy-probe-secret' } })
    try {
      const probe = 'cat /proc/[0-9]*/environ 2>/dev/null | tr "\\0" "\\n" | grep -c buddy-probe-secret'
      const outside = Bun.spawnSync(['sh', '-c', probe]).stdout.toString().trim()

      expect(Number(outside)).toBeGreaterThan(0)
      expect((await run(`${probe}; ls /proc | grep -cx ${other.pid}`)).stdout.trim().split('\n')).toEqual(['0', '0'])
    }
    finally {
      other.kill()
    }
  })

  it('failure case - cannot gain privileges', async () => {
    const result = await run('sudo -n id -u; mount -o remount,rw /usr; touch /usr/probe; echo done')

    expect(result.stdout).toBe('done\n')
    expect(existsSync('/usr/probe')).toBe(false)
  })

  it('failure case - leaves nothing behind outside the workspace', async () => {
    const name = `.buddy-probe-${process.pid}`
    const result = await run(`touch "$HOME/${name}" /tmp/${name} && ls -a "$HOME" /tmp | grep -c ${name}`)

    expect(result).toMatchObject({ exitCode: 0, stdout: '2\n' })
    expect(existsSync(join(homedir(), name))).toBe(false)
    expect(existsSync(join('/tmp', name))).toBe(false)
  })

  it('failure case - can use git, but not change it or read its token', async () => {
    git('init', '-q')
    git('config', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic c2VjcmV0')
    git('config', 'remote.origin.url', 'https://x-access-token:c2VjcmV0@github.com/o/r')
    await Bun.write(join(workspace, 'new.txt'), 'x')

    const result = await run('git status --porcelain; grep -rc c2VjcmV0 .git/config; git config core.fsmonitor ./evil; touch .git/hooks/pre-commit; true')

    expect(result.stdout).toBe('?? new.txt\n0\n')
    expect(existsSync(join(workspace, '.git/hooks/pre-commit'))).toBe(false)
    expect(git('config', '--list', '--local').stdout.toString()).toContain('c2VjcmV0')
    expect(git('config', 'core.fsmonitor').exitCode).not.toBe(0)
  })

  it('failure case - cannot read credentials kept anywhere else', async () => {
    const elsewhere = await mkdtemp(join(homedir(), '.buddy-probe-'))
    const saved = process.env.CODEX_HOME
    try {
      process.env.CODEX_HOME = elsewhere
      await Bun.write(join(elsewhere, 'auth.json'), 'elsewhere-secret')
      await Bun.write(join(workspace, 'gha-creds-1a2b.json'), 'cloud-secret')

      const result = await run(`cat gha-creds-1a2b.json "${elsewhere}/auth.json" 2>/dev/null; echo done`)
      expect(result.stdout).toBe('done\n')
    }
    finally {
      if (saved === undefined)
        delete process.env.CODEX_HOME
      else
        process.env.CODEX_HOME = saved
      await rm(elsewhere, { recursive: true, force: true })
    }
  })

  it('failure case - is killed with everything it started', async () => {
    const marker = `9${process.pid}.25`
    const result = await run(`setsid sleep ${marker} & sleep ${marker}`, { timeoutMs: 1_000 })

    expect(result.timedOut).toBe(true)
    await Bun.sleep(200)
    expect(Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`]).stdout.toString()).toBe('')
  })

  it('edge case - handles paths a shell would trip over', async () => {
    workspace = join(workspace, `it's a "dir"`)
    await mkdir(workspace)

    expect(await run('touch ok; ls')).toMatchObject({ exitCode: 0, stdout: 'ok\n' })
  })

  it('success case - runs the toolchain that is installed', async () => {
    await Bun.write(join(workspace, 'a.test.ts'), `import { expect, it } from 'bun:test'\nit('works', () => expect(1).toBe(1))\n`)

    expect(await verifyChanges(workspace, ['bun', 'test'])).toMatchObject({ ran: true, passed: true })
  })
})
