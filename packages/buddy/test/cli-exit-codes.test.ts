import type { Server } from 'bun'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const CLI = resolve(import.meta.dir, '../bin/cli.ts')

/**
 * A command that could not do its job has to say so in its exit code. In CI
 * that is the only part anybody sees: `update` without a token, and any command
 * with the registry down, used to end in a green run.
 */
describe('exit codes', () => {
  let project: string
  let server: Server<unknown>
  /** Status per package name; a published `2.0.0` when not listed. */
  let registry: Record<string, number>
  /** Status per GitHub API path; an empty list when not listed. */
  let api: Record<string, number>

  beforeEach(() => {
    project = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-exit-')))
    registry = {}
    api = {}
    server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname.slice(1))
        if (path.startsWith('api/')) {
          const failing = Object.keys(api).find(part => path.includes(part))
          return failing ? new Response('{"message":"no"}', { status: api[failing] }) : Response.json([])
        }

        const name = path.replace('npm/', '')
        if (registry[name])
          return new Response('{}', { status: registry[name] })
        return Response.json({ name, 'dist-tags': { latest: '2.0.0' }, 'versions': { '2.0.0': { name, version: '2.0.0' } } })
      },
    })
    writeFileSync(join(project, '.npmrc'), `registry=${server.url}npm/\n`)
  })

  afterEach(() => {
    server.stop(true)
    rmSync(project, { recursive: true, force: true })
  })

  // Not `declare`: Bun 1.3 takes a call to that for a type declaration, and drops it.
  function installs(dependencies: Record<string, string>): void {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project', dependencies }))
  }

  function configure(config: Record<string, unknown>): void {
    writeFileSync(join(project, 'buddy.config.ts'), `export default ${JSON.stringify(config)}\n`)
  }

  async function buddy(args: string[], env: Record<string, string> = {}): Promise<{ code: number, output: string }> {
    const child = Bun.spawn(['bun', CLI, ...args], {
      cwd: project,
      // Nothing inherited but what a process needs, so a token on this machine
      // cannot reach a command under test.
      env: { PATH: process.env.PATH ?? '', HOME: project, TMPDIR: process.env.TMPDIR ?? '/tmp', ...env },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 15_000,
      killSignal: 'SIGKILL',
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { code, output: stdout + stderr }
  }

  const repository = (): Record<string, unknown> => ({
    provider: 'github',
    owner: 'acme',
    name: 'project',
    apiUrl: `${server.url}api`,
  })

  describe('with a registry that does not answer', () => {
    it.each(['scan', 'check left-pad', 'scan --packages left-pad', 'update --dry-run'])('failure case - %s fails', async (command) => {
      installs({ 'left-pad': '^2.0.0' })
      registry['left-pad'] = 503

      const { code, output } = await buddy(command.split(' '))

      expect(output).toContain('No registry answered')
      expect(output).not.toContain('up to date')
      expect(code).toBe(1)
    })

    it('failure case - exists does not call the package missing', async () => {
      registry['left-pad'] = 403

      const { code, output } = await buddy(['exists', 'left-pad'])

      expect(output).toContain('Could not look up left-pad: HTTP 403')
      expect(output).not.toContain('does not exist')
      expect(code).toBe(1)
    })

    it('edge case - one package without an answer is named, not hidden', async () => {
      installs({ 'left-pad': '^2.0.0', '@acme/private': '^1.0.0' })
      registry['@acme/private'] = 403

      const { code, output } = await buddy(['scan'])

      expect(output).toContain('1 dependencies could not be checked: @acme/private')
      expect(output).not.toContain('All dependencies are up to date')
      expect(code).toBe(0)
    })
  })

  it('success case - a package the registry does not have is an answer', async () => {
    installs({ 'left-pad': '^2.0.0', 'unpublished': '^1.0.0' })
    registry.unpublished = 404

    const { code, output } = await buddy(['scan'])

    expect(output).toContain('All dependencies are up to date!')
    expect(code).toBe(0)
  })

  it('failure case - update without a token fails instead of completing', async () => {
    installs({ 'left-pad': '^1.0.0' })
    configure({ repository: repository() })

    const { code, output } = await buddy(['update'])

    expect(output).toContain('GITHUB_TOKEN or BUDDY_TOKEN environment variable required')
    expect(output).not.toContain('Update process completed!')
    expect(code).toBe(1)
  })

  it('failure case - update-check fails when a step does, after running the others', async () => {
    installs({})
    configure({ repository: repository() })
    Bun.spawnSync(['git', 'init', '-q'], { cwd: project })
    api.pulls = 403

    const { code, output } = await buddy(['update-check', '--dry-run'], { GITHUB_TOKEN: 'test' })

    expect(output).toContain('check for rebase requests')
    expect(output).toContain('Running branch cleanup')
    expect(output).toContain('step(s) failed')
    expect(code).toBe(1)
  })

  it('success case - update-check with nothing to do passes', async () => {
    installs({})
    configure({ repository: repository() })
    Bun.spawnSync(['git', 'init', '-q'], { cwd: project })

    const { code, output } = await buddy(['update-check', '--dry-run'], { GITHUB_TOKEN: 'test' })

    expect(output).not.toContain('failed')
    expect(code).toBe(0)
  })

  it('failure case - a review of a pull request there is none of', async () => {
    configure({ repository: repository() })
    api['pulls/999'] = 404
    const { code, output } = await buddy(['review', '999', '--light'], { GITHUB_TOKEN: 'test' })

    expect(output).toContain('Could not find open pull request #999')
    expect(code).toBe(1)
  })

  it.each([
    ['security nowhere', 'nowhere is not a directory'],
    ['security --ignore missing-timeout,unpinned', 'Unknown rule in --ignore: unpinned'],
  ])('failure case - %s checked nothing', async (command, message) => {
    const { code, output } = await buddy(command.split(' '))
    expect(output).toContain(message)
    expect(code).toBe(2)
  })

  it.each(['security', 'audit', 'scan'])('success case - %s reads the configuration it is pointed at', async (command) => {
    installs({})
    writeFileSync(join(project, 'other.ts'), `export default { packages: { strategy: 'minr' } }\n`)
    const { code, output } = await buddy([command, '--config', 'other.ts'])

    expect(output).toContain('packages.strategy: expected one of')
    expect(output).not.toContain('    at ')
    expect(code).toBe(1)
  })

  it('success case - says as much as the configuration asks for', async () => {
    installs({})
    configure({ logLevel: 'silent', package: {} })
    expect((await buddy(['scan'])).output).toBe('⚠️ Configuration: `package` is not a setting and has no effect; did you mean `packages`?\n')
    expect((await buddy(['--verbose', 'scan'])).output).toContain('up to date')
    expect((await buddy(['scan'], { BUDDY_LOG_LEVEL: 'info' })).output).toContain('up to date')
  })

  it('success case - json stays json when suggestions are applied', async () => {
    Bun.spawnSync(['git', 'init', '-q'], { cwd: project })
    writeFileSync(join(project, 'a.ts'), 'const a = 1\n')
    const child = Bun.spawnSync(['bun', CLI, 'review', '--light', '--format', 'json', '--fix', '--yes'], { cwd: project, env: { PATH: process.env.PATH ?? '', HOME: project } })

    expect(JSON.parse(child.stdout.toString())).toHaveProperty('findings')
    expect(child.stderr.toString()).toContain('Applied 0 suggestion(s)')
    expect((await buddy(['review', '--light', '--format', 'json', '--fix'])).output).toContain('Add --yes')
  })

  it('failure case - a schedule that never runs is refused', async () => {
    configure({ repository: repository(), schedule: { cron: '0 0 31 2 *' } })

    const { code, output } = await buddy(['schedule'])

    expect(output).toContain(`The schedule '0 0 31 2 *' never runs`)
    expect(code).toBe(1)
  })
})
