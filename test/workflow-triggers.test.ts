import { describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { auditParsed, parseWorkflow } from '../src/security'
import { generateUnifiedWorkflow } from '../src/setup'
import { GitHubActionsTemplate } from '../src/templates/github-actions'

interface Workflow {
  on: Record<string, { types?: string[], workflows?: string[], branches?: string[] } | undefined>
  concurrency?: unknown
  permissions: Record<string, string>
  env?: Record<string, string>
  jobs: Record<string, Job>
}

interface Job {
  if?: string
  needs?: string[]
  permissions?: Record<string, string>
  concurrency?: { 'group': string, 'cancel-in-progress': boolean, 'queue'?: string }
  steps?: Array<Record<string, unknown> & { run?: string, env?: Record<string, string> }>
}

function parse(): Workflow {
  return Bun.YAML.parse(generateUnifiedWorkflow(true)) as Workflow
}

describe('generated workflow triggers', () => {
  it('success case - is valid YAML', () => {
    expect(() => parse()).not.toThrow()
  })

  it('failure case - never uses pull_request_target', () => {
    // pull_request_target runs with write permissions and secrets in scope
    // while checking out the pull request's code. Review runs analyzers over
    // that tree, so this trigger would hand a fork write access to the repo.
    const workflow = parse()

    expect('pull_request_target' in workflow.on).toBe(false)
  })

  it('success case - reviews on open, ready and push', () => {
    const types = parse().on.pull_request?.types ?? []

    expect(types).toContain('opened')
    expect(types).toContain('ready_for_review')
    expect(types).toContain('synchronize')
  })

  it('success case - keeps the rebase-checkbox trigger', () => {
    expect(parse().on.pull_request?.types).toContain('edited')
  })

  it('success case - listens for comments on issues and reviews', () => {
    const workflow = parse()

    expect(workflow.on.issue_comment?.types).toEqual(['created'])
    expect(workflow.on.pull_request_review_comment?.types).toEqual(['created'])
  })

  it('success case - listens for completed workflow runs', () => {
    expect(parse().on.workflow_run?.types).toEqual(['completed'])
  })

  it('success case - names the workflows it listens to, or GitHub never fires it', () => {
    const { workflows, branches } = parse().on.workflow_run!

    // Everything but itself: a failed repair must not ask for another one.
    expect(workflows).toEqual(['**', '!Buddy'])
    expect(branches).toEqual(['buddy/**'])
  })
})

describe('generated jobs that write updates', () => {
  it.each(['check', 'dependency-update'])('%s can regenerate pantry.lock', (name) => {
    // Without the tool, every update in a repository with a pantry.lock failed
    // with "Executable not found in $PATH".
    const pantry = parse().jobs[name].steps?.find(step => String(step.uses).startsWith('pantry-pm/pantry'))

    expect(pantry?.if).toContain('pantry.lock')
  })

  it('checks out the default branch when a pull request edit starts the check job', () => {
    const checkout = parse().jobs.check.steps?.find(step => String(step.uses).startsWith('actions/checkout'))

    expect(checkout?.with).toMatchObject({ ref: '${{ github.event.repository.default_branch }}' })
  })
})

describe('generated workflow jobs', () => {
  it('success case - defines a job per gated output', () => {
    const jobs = parse().jobs

    for (const name of ['command', 'review', 'fix-ci', 'check', 'dependency-update', 'dashboard-update'])
      expect(jobs[name]).toBeDefined()
  })

  it('success case - every AI job is gated on its own output', () => {
    const jobs = parse().jobs

    expect(jobs.command.if).toContain('run_command')
    expect(jobs.review.if).toContain('run_review')
    expect(jobs['fix-ci'].if).toContain('run_fixci')
  })

  it('success case - the fix-ci job checks out the failing branch', () => {
    const checkout = parse().jobs['fix-ci'].steps?.find(step =>
      String(step.uses ?? '').startsWith('actions/checkout'),
    )

    expect(JSON.stringify(checkout)).toContain('workflow_run.head_branch')
  })

  it('success case - AI jobs receive provider keys from secrets', () => {
    const steps = JSON.stringify(parse().jobs.review.steps)

    expect(steps).toContain('ANTHROPIC_API_KEY')
    expect(steps).toContain('OPENAI_API_KEY')
  })

  it('success case - every job depends on determine-jobs', () => {
    const jobs = parse().jobs

    for (const [name, job] of Object.entries(jobs)) {
      if (name === 'determine-jobs')
        continue
      expect(job.needs).toContain('determine-jobs')
    }
  })
})

describe('generated workflow concurrency', () => {
  it('failure case - never lets one event discard another\'s queued run', () => {
    // One group per ref put comments, schedules and issues in the same queue,
    // where GitHub keeps a single waiting run and cancels the rest.
    expect(parse().concurrency).toBeUndefined()
  })

  it.each(['check', 'dependency-update'])('success case - %s waits its turn to write branches', (name) => {
    expect(parse().jobs[name].concurrency).toEqual({
      'group': 'buddy-branches',
      'cancel-in-progress': false,
      'queue': 'max',
    })
  })

  it.each(['review', 'gate'])('success case - a new push replaces the %s of the last one', (name) => {
    const { concurrency } = parse().jobs[name]

    expect(concurrency?.group).toContain('github.event.pull_request.number')
    expect(concurrency?.['cancel-in-progress']).toBe(true)
  })

  it('edge case - leaves out the queue setting Enterprise Server may reject', () => {
    const workflow = Bun.YAML.parse(generateUnifiedWorkflow(true, undefined, { isGitHubCom: false })) as Workflow

    expect(workflow.jobs.check.concurrency).toEqual({ 'group': 'buddy-branches', 'cancel-in-progress': false })
  })
})

describe('generated workflow security', () => {
  it('success case - passes Buddy\'s own audit', () => {
    const parsed = parseWorkflow('buddy.yml', generateUnifiedWorkflow(true))!
    const errors = auditParsed([parsed]).findings.filter(finding => finding.severity === 'error')

    expect(errors).toEqual([])
  })

  it('success case - gives tokens to steps, not to the whole workflow', () => {
    const workflow = parse()

    expect(workflow.env).toBeUndefined()
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        const isBuddy = /bunx @buddysh\/buddy|\bgh issue /.test(step.run ?? '')
        expect(Boolean(step.env?.GITHUB_TOKEN), `${name}: ${step.name}`).toBe(isBuddy)
      }
    }
  })

  it('failure case - never holds BUDDY_TOKEN next to a pull request\'s code', () => {
    for (const [name, job] of Object.entries(parse().jobs)) {
      const hasToken = job.steps?.some(step => step.env?.BUDDY_TOKEN)
      const canRunOnPullRequest = !['dependency-update', 'dashboard-update', 'issue-links'].includes(name)
      if (!hasToken || !canRunOnPullRequest)
        continue

      const checkout = job.steps?.find(step => String(step.uses).startsWith('actions/checkout'))
      expect(checkout?.with, name).toMatchObject({ ref: '${{ github.event.repository.default_branch }}' })
    }
  })

  it('success case - lets only the repair job restart a run', () => {
    const { permissions, jobs } = parse()
    const writers = Object.keys(jobs).filter(name => jobs[name].permissions?.actions === 'write')

    expect(permissions.actions).toBe('read')
    expect(writers).toEqual(['fix-ci'])
  })

  it.each([
    ['the dashboard, whatever its title', { ACTION: 'edited', ISSUE_TITLE: 'Our deps', IS_DASHBOARD: 'true' }, 'true'],
    ['a dashboard from before the hidden tag', { ACTION: 'edited', ISSUE_TITLE: 'Dependency Dashboard', IS_DASHBOARD: 'false' }, 'true'],
    ['any other issue', { ACTION: 'edited', ISSUE_TITLE: 'It broke', IS_DASHBOARD: 'false' }, 'false'],
    ['an issue somebody just opened', { ACTION: 'opened', ISSUE_TITLE: 'Dependency Dashboard', IS_DASHBOARD: 'true' }, 'false'],
  ])('success case - reads the checkboxes of %s only when they may have changed', async (_name, { ACTION, ...env }, expected) => {
    const step = parse().jobs['determine-jobs']!.steps!.find(entry => entry.run?.includes('run_check='))!
    const output = join(await mkdtemp(join(tmpdir(), 'buddy-determine-')), 'output')
    const script = step.run!.replaceAll('${{ github.event_name }}', 'issues').replace(/\$\{\{.*?\}\}/g, '')
    const { exitCode } = Bun.spawnSync(['bash', '-c', script], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT_ACTION: ACTION, PR_ACTOR: 'octocat', ...env },
    })

    expect(exitCode).toBe(0)
    expect((await Bun.file(output).text()).trim().split('\n').findLast(line => line.startsWith('run_check='))).toBe(`run_check=${expected}`)
    await rm(dirname(output), { recursive: true })
  })

  it('success case - every script is valid shell that runs no cron expression', () => {
    for (const [name, job] of Object.entries(parse().jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.run)
          continue
        const script = step.run.replace(/\$\{\{.*?\}\}/g, 'x')
        expect(Bun.spawnSync(['bash', '-n', '-c', script]).exitCode, `${name}: ${step.name}`).toBe(0)
        // An unescaped backtick in a summary runs the cron expression.
        const commands = script.replace(/^\s*#.*$/gm, '').replaceAll('\\`', '')
        expect(commands, `${name}: ${step.name}`).not.toContain('`')
      }
    }
  })
})

describe('workflows generated side by side', () => {
  it('success case - none waits for, or cancels, a run of another', () => {
    const generated = [
      ...Object.values(GitHubActionsTemplate.generateScheduledWorkflows()),
      GitHubActionsTemplate.generateComprehensiveWorkflow(),
      GitHubActionsTemplate.generateDockerWorkflow(),
      GitHubActionsTemplate.generateMonorepoWorkflow(),
      GitHubActionsTemplate.generateTestingWorkflow(),
    ]
    for (const content of generated)
      expect((Bun.YAML.parse(content) as { concurrency: { group: string } }).concurrency.group).toBe('${{ github.workflow }}-${{ github.ref }}')
  })
})
