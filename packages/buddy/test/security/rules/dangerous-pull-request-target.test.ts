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

  const OUTSIDER = checkout('${{ github.event.pull_request.head.sha }}')

  it.each([
    ['a fallback to the base', 'pull_request_target', checkout('${{ github.event.pull_request.head.sha || github.event.pull_request.base.sha }}')],
    ['env', 'pull_request_target', 'run: git checkout "$PR_SHA"\n        env:\n          PR_SHA: ${{ github.event.pull_request.head.sha }}'],
    ['a step output', 'pull_request_target', 'id: pr\n        run: echo "commit=${{ github.event.pull_request.head.sha }}" >> $GITHUB_OUTPUT\n      - ' + checkout('${{ steps.pr.outputs.commit }}')],
    ['the API', 'issue_comment', 'id: pr\n        run: |\n          commit=$(gh pr view 1 --json headRefOid -q .headRefOid)\n          echo "commit=$commit" >> "$GITHUB_OUTPUT"\n      - ' + checkout('${{ steps.pr.outputs.commit }}')],
    ['a script', 'issue_comment', 'id: pr\n        uses: actions/github-script@v7\n        with:\n          script: |\n            core.setOutput(\'commit\', pr.data.head.sha)\n      - ' + checkout('${{ steps.pr.outputs.commit }}')],
  ])('follows a ref through %s', (_name, on, step) => {
    expect(check(job(on, step))).toHaveLength(1)
  })

  it('follows a ref through the output of another job', () => {
    const f = check(`on: pull_request_target
jobs:
  find:
    runs-on: ubuntu-latest
    outputs:
      branch: \${{ steps.pr.outputs.branch }}
    steps:
      - id: pr
        run: echo "branch=$HEAD" >> "$GITHUB_OUTPUT"
        env:
          HEAD: \${{ github.head_ref }}
  build:
    needs: find
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ needs.find.outputs.branch }}
`)
    expect(f.map(({ line }) => line)).toEqual([18])
  })

  it.each([
    ['a check for strangers', 'github.event.pull_request.author_association == \'NONE\''],
    ['a check for contributors', 'contains(fromJSON(\'["OWNER", "CONTRIBUTOR"]\'), github.event.pull_request.author_association)'],
    ['a check turned around', '!(github.event.pull_request.author_association == \'OWNER\')'],
    ['another event or anything', 'github.event_name == \'push\' || github.event.action == \'opened\''],
    ['only forks', 'github.event.pull_request.head.repo.full_name != github.repository'],
    ['a bot anybody can summon', 'github.actor == \'dependabot[bot]\''],
    ['a label that outlives the push it was given for', 'contains(github.event.pull_request.labels.*.name, \'safe\')'],
  ])('flags a job behind %s', (_name, condition) => {
    expect(check(job('pull_request_target', OUTSIDER, `"${condition.replaceAll('"', '\\"')}"`))).toHaveLength(1)
  })

  it.each([
    ['one of several roles', '(github.event.pull_request.author_association == \'OWNER\' || github.event.pull_request.author_association == \'MEMBER\') && github.event.action == \'opened\''],
    ['a named person', 'github.event.pull_request.user.login == \'chris\''],
    ['a merge', '${{ github.event.pull_request.merged == true }}'],
    ['not a fork', '${{ !github.event.pull_request.head.repo.fork }}'],
    ['its own head repository', 'github.event.pull_request.head.repo.full_name == github.event.pull_request.base.repo.full_name'],
  ])('accepts a job behind %s', (_name, condition) => {
    expect(check(job('pull_request_target', OUTSIDER, `"${condition}"`))).toEqual([])
  })

  it('accepts a label as a review when only adding one starts the workflow', () => {
    const condition = 'contains(github.event.pull_request.labels.*.name, \'safe\')'
    expect(check(job('\n  pull_request_target:\n    types: [labeled]', OUTSIDER, condition))).toEqual([])
    expect(check(job('\n  pull_request_target:\n    types: [labeled, synchronize]', OUTSIDER, condition))).toHaveLength(1)
  })

  it('accepts a job that needs one only trusted people start, unless it always runs', () => {
    const workflow = (condition: string): string => `on: issue_comment
jobs:
  authorize:
    if: github.event.comment.author_association == 'OWNER'
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
  build:
    needs: [authorize]${condition}
    runs-on: ubuntu-latest
    steps:
      - run: gh pr checkout 1
`
    expect(check(workflow(''))).toEqual([])
    expect(check(workflow('\n    if: always()'))).toHaveLength(1)
  })

  const artifact = (path: string, run: string): string =>
    `uses: actions/download-artifact@v4\n        with:\n          run-id: \${{ github.event.workflow_run.id }}${path && `\n          path: ${path}`}\n      - run: ${run}`

  it.each([
    ['a script in it', '', 'bash ./out/run.sh'],
    ['the project it was unpacked over', '', 'bun install'],
    ['a script in its directory', '${{ runner.temp }}/pr', '"$RUNNER_TEMP/pr/run.sh"'],
    ['its directory', 'pr', 'cd pr && npm test'],
  ])('flags running %s', (_name, path, run) => {
    const f = check(job('workflow_run', artifact(path, run)))
    expect(f.map(x => x.message)).toEqual(['Job `b` runs files from an artifact of another run under `workflow_run`.'])
  })

  it.each([
    ['reading it', 'pr', 'node scripts/comment.js pr/coverage.json', ''],
    ['a job for pushes', '', 'bash run.sh', 'github.event.workflow_run.event == \'push\''],
  ])('accepts an artifact and %s', (_name, path, run, condition) => {
    expect(check(job('workflow_run', artifact(path, run), condition))).toEqual([])
  })
})
