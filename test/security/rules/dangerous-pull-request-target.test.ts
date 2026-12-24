import { describe, expect, it } from 'bun:test'
import { parseWorkflow } from '../../../src/security/parser'
import { dangerousPullRequestTarget } from '../../../src/security/rules/dangerous-pull-request-target'

function check(yaml: string) {
  const wf = parseWorkflow('test.yml', yaml)!
  return dangerousPullRequestTarget.check(wf)
}

describe('dangerous-pull-request-target rule', () => {
  it('passes a normal pull_request workflow', () => {
    const f = check(`name: t\non: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`)
    expect(f).toEqual([])
  })

  it('flags pull_request_target + checkout of head sha', () => {
    const f = check(`name: t\non: pull_request_target\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`)
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('error')
    expect(f[0].ruleId).toBe('dangerous-pull-request-target')
  })

  it('flags pull_request_target + checkout of github.head_ref', () => {
    const f = check(`name: t\non: pull_request_target\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.head_ref }}\n`)
    expect(f.length).toBe(1)
  })

  it('passes pull_request_target without explicit ref', () => {
    // Default ref under pull_request_target is the base — safe.
    const f = check(`name: t\non: pull_request_target\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n`)
    expect(f).toEqual([])
  })

  it('handles list of triggers', () => {
    const f = check(`name: t\non: [push, pull_request_target]\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`)
    expect(f.length).toBe(1)
  })

  /** A workflow with one job, whose only step is given. */
  const job = (on: string, step: string, condition = ''): string =>
    `on: ${on}\njobs:\n  b:\n    runs-on: ubuntu-latest\n${condition ? `    if: ${condition}\n` : ''}    steps:\n      - ${step}\n`
  const checkout = (ref: string): string => `uses: actions/checkout@v4\n        with:\n          ref: ${ref}`

  it.each([
    ['the merge commit', 'pull_request_target', checkout('${{ github.event.pull_request.merge_commit_sha }}')],
    ['the head of a workflow_run', 'workflow_run', checkout('${{ github.event.workflow_run.head_sha }}')],
    ['a pull request ref from a comment', 'issue_comment', checkout('refs/pull/${{ github.event.issue.number }}/head')],
    ['gh', 'issue_comment', 'run: gh pr checkout "$PR"'],
    ['git', 'pull_request_target', 'run: |\n          git fetch origin pull/$PR/head:pr\n          git checkout pr'],
    ['git with an expression', 'pull_request_target', 'run: git checkout ${{ github.event.pull_request.head.sha }}'],
  ])('flags a checkout through %s', (_name, on, step) => {
    const f = check(job(on, step))
    expect(f.map(x => x.ruleId)).toEqual(['dangerous-pull-request-target'])
    expect(f[0]!.message).toContain(`\`${on}\``)
    expect(f[0]!.line).toBeGreaterThan(5)
  })

  it.each([
    ['a branch of the repository itself', 'workflow_run', checkout('${{ github.event.workflow_run.head_branch }}'), ''],
    ['a fetch nothing checks out', 'pull_request_target', 'run: git fetch origin pull/$PR/head && git diff main FETCH_HEAD', ''],
    ['a job for the project\'s own branches', 'pull_request_target', checkout('${{ github.event.pull_request.head.sha }}'), 'github.event.pull_request.head.repo.full_name == github.repository'],
    ['a job for trusted commenters', 'issue_comment', 'run: gh pr checkout 1', 'contains(fromJSON(\'["OWNER"]\'), github.event.comment.author_association)'],
    ['a job for another event', '[pull_request_target, push]', checkout('${{ github.event.pull_request.head.sha }}'), 'github.event_name == \'push\''],
  ])('accepts %s', (_name, on, step, condition) => {
    expect(check(job(on, step, condition))).toEqual([])
  })

  it('flags a condition only one side of which is strict', () => {
    expect(check(job('issue_comment', 'run: gh pr checkout 1', 'github.event.comment.author_association == \'OWNER\' || true'))).toHaveLength(1)
  })
})
