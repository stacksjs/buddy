import type { Checkout, Run, Runs } from '../src/runs'
import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { actionArguments, actions, command, createRuns, RunError } from '../src/runs'

const folders: string[] = []
const open: Runs[] = []
afterEach(() => {
  open.splice(0).forEach(runs => runs.close())
  folders.splice(0).forEach(folder => rmSync(folder, { recursive: true, force: true }))
})

/** A checkout with one bug, and a stand-in for the CLI that proposes its fix. */
async function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-runs-')))
  folders.push(root)
  const path = join(root, 'checkout')
  mkdirSync(path)
  const git = async (...args: string[]) => {
    const result = await command(['git', '-c', 'user.name=Buddy', '-c', 'user.email=buddy@example.test', ...args], { cwd: path })
    if (result.code !== 0) throw new Error(result.error)
    return result.output.trim()
  }
  await git('init', '-q')
  await git('config', 'user.name', 'Buddy')
  await git('config', 'user.email', 'buddy@example.test')
  await git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(path, 'sum.ts'), 'export const sum = (a: number, b: number) => a - b\n')
  writeFileSync(join(path, 'sum.test.ts'), 'import { expect, test } from \'bun:test\'\nimport { sum } from \'./sum\'\ntest(\'adds\', () => expect(sum(2, 3)).toBe(5))\n')
  await git('add', '.')
  await git('commit', '-qm', 'start')
  const headSha = await git('rev-parse', 'HEAD')
  const cli = join(root, 'cli.ts')
  writeFileSync(cli, `
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'update') { console.log('updating'); await Bun.sleep(60_000) }
if (args[0] === 'doctor') { console.error('no credentials'); process.exit(3) }
const file = process.env.BUDDY_DESKTOP_REVIEW_PREVIEW_FILE
if (file) writeFileSync(file, JSON.stringify({ headSha: '${headSha}', fixes: [{ path: 'sum.ts', line: 1,
  original: 'export const sum = (a: number, b: number) => a - b', replacement: 'export const sum = (a: number, b: number) => a + b' }] }))
console.log([process.env.GITHUB_REPOSITORY, process.env.BUDDY_DESKTOP_CODEX ?? 'no codex', ...args].join(' '))
`)
  const checkout: Checkout = { id: 'one', name: 'checkout', path, repository: 'acme/sum' }
  const start = (folder = 'data', earlier: string[] = []) => {
    const runs = createRuns({ dataDir: join(root, folder), earlier: earlier.map(name => join(root, name)), cli: () => [process.execPath, cli], checkouts: async () => [checkout] })
    open.push(runs)
    return runs
  }
  return { root, path, checkout, git, start }
}

async function settled(runs: Runs, run: Run): Promise<Run> {
  for (let tries = 0; tries < 400; tries++) {
    const now = runs.list().runs.find(item => item.id === run.id)!
    if (now.status !== 'running' && !Object.values(now.fixChecks ?? {}).some(check => check.status === 'running')) return now
    await Bun.sleep(25)
  }
  throw new Error('The run did not finish.')
}

function refusal(ask: () => unknown): string {
  try { ask() }
  catch (failure) { if (failure instanceof RunError) return `${failure.status} ${failure.message}` }
  return 'allowed'
}

test('every action has a command, and those that write ask first', async () => {
  const { checkout, start } = await project()
  const runs = start()
  for (const [action, spec] of Object.entries(actions)) {
    expect(actionArguments(action as keyof typeof actions, '7').length).toBeGreaterThan(0)
    if (spec.writes) expect(refusal(() => runs.start({ action, number: 7, kind: spec.requires }, checkout))).toBe('409 Confirm the action before running it.')
  }
  expect(refusal(() => runs.start({ action: 'constructor' }, checkout))).toStartWith('400')
  expect(refusal(() => runs.start({ action: 'review-pr', number: 7, kind: 'issue' }, checkout))).toStartWith('400')
  expect(refusal(() => runs.start({ action: 'review-pr', number: '7; ls', kind: 'pull' }, checkout))).toStartWith('400')
  expect(runs.list().runs).toEqual([])
})

test('keeps what a run printed, for a success and a failure', async () => {
  const { checkout, start } = await project()
  const runs = start()
  const scan = await settled(runs, runs.start({ action: 'scan' }, checkout))
  expect([scan.status, scan.output]).toEqual(['complete', 'acme/sum no codex scan'])
  const review = await settled(runs, runs.start({ action: 'review-pr', number: 7, kind: 'pull' }, checkout))
  expect(review.output).toBe('acme/sum 1 review 7 --dry-run')
  const doctor = await settled(runs, runs.start({ action: 'doctor' }, checkout))
  expect([doctor.status, doctor.output]).toEqual(['failed', 'no credentials'])
  expect(start().list().runs.map(run => run.action)).toEqual(['doctor', 'review-pr', 'scan'])
})

test('works on one thing at a time in a repository, and stops when asked', async () => {
  const { checkout, start } = await project()
  const runs = start()
  const update = runs.start({ action: 'update', confirmed: true }, checkout)
  expect(refusal(() => runs.start({ action: 'scan' }, checkout))).toBe('409 Buddy is already working on this repository.')
  // Another copy of the app finds a run that never reported a result.
  expect(start().list().runs[0]).toMatchObject({ id: update.id, status: 'failed', output: expect.stringContaining('Buddy closed before') })
  runs.cancel(update.id)
  expect((await settled(runs, update)).status).toBe('cancelled')
  expect(refusal(() => runs.cancel(update.id))).toBe('409 This run has already finished.')
})

test('takes a proposed fix from preview to a tested commit', async () => {
  const { path, checkout, git, start } = await project()
  const runs = start()
  const run = await settled(runs, runs.start({ action: 'preview-pr-fixes', number: 7, kind: 'pull' }, checkout))
  const ask = { runId: run.id, fixIndex: 0, confirmed: true, message: 'fix: add instead of subtract' }
  expect(run.fixPreview?.fixes).toHaveLength(1)
  expect(await runs.fix('apply', { ...ask, confirmed: false }).catch(failure => failure.status)).toBe(409)
  expect(await runs.fix('test', ask).catch(failure => failure.message)).toBe('Apply the fix in a worktree first.')

  const applied = await runs.fix('apply', ask) as { path: string }
  expect(readFileSync(join(applied.path, 'sum.ts'), 'utf8')).toContain('a + b')
  expect(readFileSync(join(path, 'sum.ts'), 'utf8')).toContain('a - b')
  expect(await runs.fix('commit', ask).catch(failure => failure.message)).toBe('Run the tests successfully before committing.')

  await runs.fix('test', ask)
  expect((await settled(runs, run)).fixChecks?.[0]).toMatchObject({ status: 'passed', files: ['sum.test.ts'] })
  const commit = await runs.fix('commit', ask) as { sha: string, branch: string }
  expect(await git('log', '-1', '--format=%s', commit.branch)).toBe(ask.message)

  expect(await runs.fix('remove', ask)).toEqual({ removed: true, branch: commit.branch })
  expect(existsSync(applied.path)).toBe(false)
  expect(await git('rev-parse', commit.branch)).toBe(commit.sha)
}, 60_000)

test('carries over the runs of an earlier Buddy once, with the fixes applied there', async () => {
  const { root, checkout, start } = await project()
  const before = start('before')
  const run = await settled(before, before.start({ action: 'preview-pr-fixes', number: 7, kind: 'pull' }, checkout))
  const ask = { runId: run.id, fixIndex: 0, confirmed: true, message: 'fix: add instead of subtract' }
  const applied = await before.fix('apply', ask) as { path: string }
  const saved = readFileSync(join(root, 'before/runs.json'), 'utf8')
  mkdirSync(join(root, 'damaged'))
  writeFileSync(join(root, 'damaged/runs.json'), '[{')

  const now = start('now', ['before', 'damaged', 'missing', 'now'])
  expect(now.list().runs.map(item => item.id)).toEqual([run.id])
  expect(now.list().problem).toContain(join(root, 'damaged/runs.json'))
  expect(readFileSync(join(root, 'before/runs.json'), 'utf8')).toBe(saved)
  expect(readFileSync(join(root, 'damaged/runs.json'), 'utf8')).toBe('[{')

  const scan = await settled(now, now.start({ action: 'scan' }, checkout))
  const later = start('now', ['before'])
  expect(later.list().runs.map(item => item.id)).toEqual([scan.id, run.id])
  await later.fix('test', ask)
  expect((await settled(later, run)).fixChecks?.[0].status).toBe('passed')
  await later.fix('commit', ask)
  await later.fix('remove', ask)
  expect(existsSync(applied.path)).toBe(false)
}, 60_000)
