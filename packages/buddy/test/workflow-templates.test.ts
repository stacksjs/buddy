import type { ParsedWorkflow } from '../src/security/types'
import { describe, expect, it } from 'bun:test'
import { validateWorkflowGeneration } from '../src/setup'
import { GitHubActionsTemplate } from '../src/templates/github-actions'
import { generateGitLabPipeline } from '../src/templates/gitlab-ci'

interface Step { name?: string, uses?: string, run?: string, if?: string }
const read = (content: string): { name: string, on: { push?: { branches: string[] } }, jobs: Record<string, { steps: Step[] }> } =>
  Bun.YAML.parse(content) as ParsedWorkflow['data'] as never
const stepsOf = (content: string): Step[] => Object.values(read(content).jobs).flatMap(job => job.steps)
const position = (steps: Step[], matches: (step: Step) => boolean | undefined): number => steps.findIndex(step => matches(step))

describe('generated workflow templates', () => {
  const custom = (name: string): string => GitHubActionsTemplate.generateCustomWorkflow({ name, schedule: '0 9 * * 1', strategy: 'patch' }, {})
  const templates: Array<[string, string]> = [
    ['custom', custom('weekly')],
    ['comprehensive', GitHubActionsTemplate.generateComprehensiveWorkflow({})],
    ['docker', GitHubActionsTemplate.generateDockerWorkflow({})],
    ['monorepo', GitHubActionsTemplate.generateMonorepoWorkflow({})],
  ]

  it.each(templates)('success case - %s is a workflow GitHub accepts', async (_name, content) => {
    expect((await validateWorkflowGeneration(content)).errors).toEqual([])
  })

  it.each(templates)('success case - %s installs only where there is something to install', (_name, content) => {
    const installs = stepsOf(content).filter(step => /\bbun install\b/.test(step.run ?? ''))
    expect(installs.length).toBeGreaterThan(0)
    for (const step of installs)
      expect(step.if).toContain('hashFiles(\'package.json\')')
  })

  it('success case - pnpm and Yarn are there before Buddy regenerates their lock files', () => {
    for (const content of [custom('weekly'), GitHubActionsTemplate.generateMonorepoWorkflow({})]) {
      const steps = stepsOf(content)
      const corepack = position(steps, step => step.run?.includes('corepack enable'))
      expect(corepack).toBeGreaterThan(-1)
      expect(corepack).toBeLessThan(position(steps, step => step.run?.includes('buddy update')))
    }
    expect(generateGitLabPipeline()).toContain('corepack enable')
  })

  it('success case - the Docker job has git before it checks out', () => {
    const steps = stepsOf(GitHubActionsTemplate.generateDockerWorkflow({}))
    const git = position(steps, step => step.run?.includes('install --yes --no-install-recommends git'))
    expect(git).toBeGreaterThan(-1)
    expect(git).toBeLessThan(position(steps, step => step.uses?.startsWith('actions/checkout')))
    expect(steps.some(step => step.run?.includes('safe.directory "$GITHUB_WORKSPACE"'))).toBe(true)
  })

  it('success case - a monorepo is updated in one run', () => {
    const content = GitHubActionsTemplate.generateMonorepoWorkflow({})
    expect(Object.keys(read(content).jobs)).toHaveLength(1)
    expect(content).not.toContain('matrix')
  })

  it('edge case - a name YAML would misread survives', () => {
    for (const name of ['Deps: weekly', '#1 job', 'say "hi"', '- a'])
      expect(read(custom(name)).name).toContain(name)
  })

  it('success case - the security audit follows the default branch', () => {
    expect(read(GitHubActionsTemplate.generateSecurityAuditWorkflow('trunk')).on.push?.branches).toEqual(['trunk'])
    expect(read(GitHubActionsTemplate.generateSecurityAuditWorkflow()).on.push?.branches).toEqual(['main'])
  })
})
