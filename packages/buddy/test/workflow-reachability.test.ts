import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import type { WorkflowPreset } from '../src/setup'
import { generateUnifiedWorkflow, getWorkflowPreset } from '../src/setup'

interface Step { id?: string, run?: string, env?: Record<string, string> }
interface Job { if?: string, needs?: string | string[], steps?: Step[] }
interface Workflow { jobs: Record<string, Job> }

const REPOSITORY = 'acme/app'

/** What GitHub knows when it evaluates a run. */
interface Run {
  github: { event_name: string, actor: string, repository: string, event: Record<string, unknown> }
  secrets: Record<string, string>
}

/**
 * Evaluate the part of GitHub's expression syntax this workflow uses.
 *
 * Rewritten to JavaScript rather than interpreted: the operators mean the same
 * in both, apart from properties of things that are not there, which are empty
 * on GitHub, and the hyphen in `determine-jobs`.
 */
function evaluate(expression: string, context: Record<string, unknown>): unknown {
  const body = expression
    .replace(/^\$\{\{|\}\}$/g, '')
    .replace(/always\(\)/g, 'true')
    .replace(/needs\.determine-jobs\./g, 'needs["determine-jobs"].')
    .replace(/(?<=\w|\])\.(?=[a-z])/gi, '?.')
  const contains = (text: unknown, part: string): boolean => String(text ?? '').toLowerCase().includes(part.toLowerCase())
  const names = Object.keys(context)

  // eslint-disable-next-line no-new-func
  return new Function('contains', ...names, `return (${body})`)(contains, ...names.map(name => context[name])) ?? ''
}

/** The jobs a run starts, found by running the script that decides. */
async function startedJobs(run: Run, preset?: WorkflowPreset, reviewLabels = false): Promise<string[]> {
  const { jobs } = Bun.YAML.parse(generateUnifiedWorkflow(false, preset, { issueLinks: true, reviewLabels })) as Workflow
  const secrets = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GOOGLE_API_KEY: '', OPENROUTER_API_KEY: '', ...run.secrets }
  const step = jobs['determine-jobs']!.steps!.find(({ id }) => id === 'determine')!
  const context = { github: run.github, secrets }
  const fill = (text: string): string => text.replace(/\$\{\{.*?\}\}/g, match => String(evaluate(match, context)))

  const output = join(await mkdtemp(join(tmpdir(), 'buddy-determine-')), 'output')
  const { exitCode, stderr } = Bun.spawnSync(['bash', '-c', fill(step.run!)], {
    env: {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: REPOSITORY,
      ...Object.fromEntries(Object.entries(step.env!).map(([name, value]) => [name, fill(value)])),
    },
  })
  expect(stderr.toString()).toBe('')
  expect(exitCode).toBe(0)
  const outputs = Object.fromEntries((await Bun.file(output).text()).trim().split('\n').map(line => line.split('=')))
  await rm(dirname(output), { recursive: true })

  const starts = (name: string): boolean => {
    const job = jobs[name]
    if (!job)
      throw new Error(`${name} is needed and does not exist`)
    const isWanted = job.if === undefined || Boolean(evaluate(job.if, { github: run.github, needs: { 'determine-jobs': { outputs } } }))
    // A job whose dependency was skipped is skipped with it, unless its own
    // condition contains a status function.
    const isHeldBack = !/always\(\)/.test(job.if ?? '') && [job.needs ?? []].flat().some(needed => !starts(needed))
    return isWanted && !isHeldBack
  }
  return Object.keys(jobs).filter(name => name !== 'determine-jobs' && starts(name))
}

function run(event_name: string, event: Record<string, unknown> = {}, options: { actor?: string, secrets?: Record<string, string> } = {}): Run {
  return {
    github: { event_name, actor: options.actor ?? 'octocat', repository: REPOSITORY, event },
    secrets: options.secrets ?? { ANTHROPIC_API_KEY: 'key' },
  }
}

const pullRequest = (action: string, fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  action,
  pull_request: { number: 1, body: '', merged: false, head: { ref: 'feature', repo: { full_name: REPOSITORY } }, ...fields },
})
const fork = { head: { ref: 'main', repo: { full_name: 'somebody/app' } } }
const buddyBranch = { head: { ref: 'buddy/update-react', repo: { full_name: REPOSITORY } } }
const failedRun = { workflow_run: { conclusion: 'failure', head_branch: 'buddy/update-react', head_repository: { full_name: REPOSITORY } } }

/**
 * Every job used to need one called `setup`, whose condition listed four of
 * the eleven reasons to run, so seven jobs could never start. These follow the
 * whole path from an event to the jobs it is for.
 */
describe('generated workflow reachability', () => {
  it.each<[string, Run, string[]]>([
    ['a pull request opened', run('pull_request', pullRequest('opened')), ['gate', 'touch', 'review']],
    ['a pull request pushed to', run('pull_request', pullRequest('synchronize')), ['gate', 'review']],
    ['a pull request retitled', run('pull_request', pullRequest('edited')), ['gate']],
    ['a finishing touch ticked', run('pull_request', pullRequest('edited', { body: 'x <!-- buddy:touches -->' })), ['gate', 'touch']],
    ['a rebase box ticked', run('pull_request', pullRequest('edited', buddyBranch)), ['gate', 'check']],
    ['a pull request merged', run('pull_request', pullRequest('closed', { merged: true })), ['post-merge']],
    ['a pull request abandoned', run('pull_request', pullRequest('closed')), []],
    ['a comment for buddy', run('issue_comment', { action: 'created', comment: { body: '@buddy review' } }), ['command']],
    ['a comment for somebody else', run('issue_comment', { action: 'created', comment: { body: 'looks good' } }), []],
    ['a failed run on a buddy branch', run('workflow_run', failedRun), ['fix-ci']],
    ['a green run', run('workflow_run', { workflow_run: { ...failedRun.workflow_run, conclusion: 'success' } }), []],
    ['an issue opened', run('issues', { action: 'opened', issue: { title: 'Bug', body: '' } }), ['issue-links']],
    ['an issue edited', run('issues', { action: 'edited', issue: { title: 'Bug', body: 'more' } }), []],
    ['an issue action ticked', run('issues', { action: 'edited', issue: { title: 'Bug', body: '<!-- buddy:quick-links -->' } }), ['issue-links']],
    ['the dashboard edited', run('issues', { action: 'edited', issue: { title: 'Deps', body: '<!-- buddy:dashboard -->' } }), ['check']],
    ['a manual run', run('workflow_dispatch', { inputs: { job: 'update' } }), ['dependency-update']],
    ['a scheduled update', run('schedule', { schedule: '0 9 * * *' }), ['dependency-update']],
    ['the health report', run('schedule', { schedule: '0 9 * * 1' }), ['report', 'dependency-update']],
  ])('success case - %s starts what it is for, and nothing else', async (_name, event, expected) => {
    expect(await startedJobs(event)).toEqual(expected)
  })

  it('failure case - offers finishing touches only where they can run', async () => {
    // A fork's branch is not in this repository, and without a key no touch works.
    expect(await startedJobs(run('pull_request', pullRequest('opened', fork)))).toEqual(['gate', 'review'])
    expect(await startedJobs(run('pull_request', pullRequest('opened'), { secrets: {} }))).toEqual(['gate', 'review'])
  })

  it('failure case - the bot does not answer its own edits', async () => {
    const actor = 'github-actions[bot]'
    expect(await startedJobs(run('pull_request', pullRequest('edited', { body: '<!-- buddy:touches -->' }), { actor }))).toEqual(['gate'])
    expect(await startedJobs(run('issues', { action: 'edited', issue: { title: 'Bug', body: '<!-- buddy:quick-links -->' } }, { actor }))).toEqual([])
  })

  it('success case - a label starts a review where labels decide about them, and nothing else', async () => {
    expect(await startedJobs(run('pull_request', pullRequest('labeled')), undefined, true)).toEqual(['review'])
    expect(await startedJobs(run('pull_request', pullRequest('opened')), undefined, true)).toEqual(['gate', 'touch', 'review'])
    expect(generateUnifiedWorkflow(false, undefined, { reviewLabels: true })).toContain('closed, labeled]')
    expect(generateUnifiedWorkflow(false)).not.toContain('labeled')
  })

  it('success case - a new issue starts nothing while quick-links are off', () => {
    expect(generateUnifiedWorkflow(false)).toContain('types: [edited]')
    expect(generateUnifiedWorkflow(false, undefined, { issueLinks: true })).toContain('types: [edited, opened]')
  })
})

describe('the testing preset', () => {
  /** The `DRY_RUN` a step of the update job gets. */
  function dryRunFor(event: Run, preset: string): string {
    const { jobs } = Bun.YAML.parse(generateUnifiedWorkflow(false, getWorkflowPreset(preset))) as Workflow
    const step = jobs['dependency-update']!.steps!.find(({ run }) => run?.includes('buddy update'))!
    return String(evaluate(step.env!.DRY_RUN!, { github: event.github }))
  }

  it('success case - only shows what scheduled runs would do, and does what a person asks for', () => {
    expect(dryRunFor(run('schedule'), 'testing')).toBe('true')
    expect(dryRunFor(run('workflow_dispatch', { inputs: { dry_run: 'false' } }), 'testing')).toBe('false')
    expect(dryRunFor(run('workflow_dispatch', { inputs: { dry_run: 'true' } }), 'standard')).toBe('true')
    expect(dryRunFor(run('schedule'), 'standard')).toBe('false')
  })
})
