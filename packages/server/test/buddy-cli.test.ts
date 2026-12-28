import { emptyState } from '@harness/engine'
import { afterAll, beforeAll, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { bundledBuddy, ProjectTools, toolGroups } from '../src/project-tools'
import { checkout } from './support/stand-in-buddy'

/** What each tool runs, for pull request or issue 7. */
const commands: Record<string, string> = {
  'analyze-pr': 'review 7 --light --dry-run',
  'review-pr': 'review 7 --dry-run',
  'preview-pr-fixes': 'review 7 --preview-fixes',
  'post-review': 'review 7',
  'diagnose-ci': 'fix-ci --pr 7 --dry-run',
  'repair-ci': 'fix-ci --pr 7',
  'check-gates': 'gate 7 --dry-run',
  'publish-gates': 'gate 7',
  'preview-touch': 'touch 7 --dry-run',
  'run-touch': 'touch 7',
  'rebase-pr': 'rebase 7',
  'preview-issue': 'handle-issue --issue 7 --dry-run',
  'triage-issue': 'handle-issue --issue 7',
  'review-local': 'review',
  'fix-local': 'review --fix --yes',
  'scan': 'scan',
  'preview-update': 'update --dry-run',
  'update': 'update',
  'dashboard': 'dashboard',
  'report': 'report',
  'vuln-audit': 'audit --format pretty --fail-on none',
  'audit': 'security --format pretty --no-color',
  'branches': 'list-branches',
  'cleanup': 'cleanup --dry-run',
  'doctor': 'doctor',
}
/** What people type themselves, besides the commands above. */
const typed = ['handle-comment', 'post-merge', 'run', 'setup', 'check', 'update-check', 'schedule', 'open-settings', 'generate-workflows',
  'discord-alerts', 'info', 'versions', 'latest', 'exists', 'deps', 'compare', 'search', 'stacks']

const folder = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddy-cli-')))
const savedProjects = process.env.BUDDY_PROJECTS_FILE
const state = emptyState()
// Built here, so that no scanner takes it for a real one.
const secret = ['ghp', 'a1B2c3D4e5'.repeat(4).slice(0, 36)].join('_')
const cli = join(folder, 'cli.ts')
beforeAll(() => {
  process.env.BUDDY_PROJECTS_FILE = join(folder, 'projects.json')
  state.workspaces.set(1, { id: 1, profileId: 1, path: checkout(folder, 'app'), trusted: true })
  writeFileSync(cli, `console.log('buddy ' + process.argv.slice(2).join(' ')); console.log('using ${secret}')`)
})
afterAll(() => {
  if (savedProjects === undefined) delete process.env.BUDDY_PROJECTS_FILE
  else process.env.BUDDY_PROJECTS_FILE = savedProjects
  rmSync(folder, { recursive: true, force: true })
})

async function finished(tools: ProjectTools, id: string) {
  for (let tries = 0; tries < 400; tries++) {
    const run = tools.runs.list().runs.find(item => item.id === id)!
    if (run.status !== 'running') return run
    await Bun.sleep(10)
  }
  throw new Error('The run did not finish.')
}

it('starts the right command for every tool, and keeps secrets out of what it saves', async () => {
  const directory = join(folder, 'runs')
  const tools = new ProjectTools({ directory, state: () => state, registered: () => [], token: async () => undefined, cli: () => [process.execPath, cli] })
  const ran: Record<string, string> = {}
  for (const kind of ['pull', 'issue', 'project'] as const) {
    for (const action of toolGroups(kind).flatMap(group => group.actions)) {
      const run = await tools.start({ action: action.id, repository: 'acme/app', confirmed: true, ...(kind === 'project' ? {} : { kind, number: 7 }) })
      const { status, output } = await finished(tools, run.id)
      expect(status).toBe('complete')
      ran[action.id] = output.match(/^buddy (.*)$/m)?.[1] ?? ''
    }
  }
  tools.close()
  expect(ran).toEqual(commands)
  expect(readFileSync(join(directory, 'runs.json'), 'utf8')).not.toContain(secret)
}, 60_000)

it('ships a CLI that has every command and option these use', async () => {
  const buddy = bundledBuddy()!
  const names = [...new Set([...Object.values(commands).map(command => command.split(' ')[0]!), ...typed])]
  const help = new Map<string, string>()
  const read = async () => {
    for (let name = names.pop(); name; name = names.pop()) {
      const child = Bun.spawn([...buddy, name, '--help'], { cwd: folder, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
      const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()])
      expect([name, code]).toEqual([name, 0])
      help.set(name, output)
    }
  }
  await Promise.all([read(), read()])
  for (const command of Object.values(commands)) {
    const [name, ...rest] = command.split(' ') as [string, ...string[]]
    expect(help.get(name)).toContain(`buddy ${name}`)
    for (const option of rest.filter(word => word.startsWith('--') && word !== '--no-color')) expect([command, help.get(name)!.includes(option)]).toEqual([command, true])
  }
}, 60_000)

it('takes over the last 50 runs of the first Buddy, and says which one was cut off', async () => {
  const first = join(folder, 'first')
  mkdirSync(first)
  writeFileSync(join(first, 'runs.json'), JSON.stringify(Array.from({ length: 60 }, (_, index) => ({
    id: `run-${index}`, action: 'scan', title: 'Scan dependencies', repository: 'acme/app', number: null, kind: 'project',
    startedAt: '2026-12-01T00:00:00Z', status: index ? 'complete' : 'running', output: `run ${index}`,
  }))))
  const tools = new ProjectTools({ directory: join(folder, 'now'), earlier: [first], state: () => state, registered: () => [], token: async () => undefined, cli: () => [process.execPath, cli] })
  const { runs } = tools.runs.list()
  expect(runs).toHaveLength(50)
  expect(runs[0]).toMatchObject({ id: 'run-0', status: 'failed' })
  expect(runs[0]!.output).toMatch(/closed|stopped|interrupted|restart/i)
  expect(runs[1]).toMatchObject({ id: 'run-1', status: 'complete', repository: 'acme/app', output: 'run 1' })
  tools.close()
})
