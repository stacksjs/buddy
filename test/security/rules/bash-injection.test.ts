import { describe, expect, it } from 'bun:test'
import { parseWorkflow } from '../../../src/security/parser'
import { bashInjection } from '../../../src/security/rules/bash-injection'

function check(yaml: string) {
  const wf = parseWorkflow('test.yml', yaml)!
  return bashInjection.check(wf)
}

describe('bash-injection rule', () => {
  it('flags github.event.pull_request.title', () => {
    const f = check(`name: t\non: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "\${{ github.event.pull_request.title }}"\n`)
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('error')
    expect(f[0].ruleId).toBe('bash-injection')
  })

  it('flags github.head_ref', () => {
    const f = check(`name: t\non: pull_request_target\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: git checkout \${{ github.head_ref }}\n`)
    expect(f.length).toBe(1)
  })

  it('passes secrets.* references', () => {
    const f = check(`name: t\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "\${{ secrets.MY_TOKEN }}"\n`)
    expect(f).toEqual([])
  })

  it('passes runner.* and env.* references', () => {
    const f = check(`name: t\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          FOO: bar\n        run: echo \${{ runner.os }} \${{ env.FOO }}\n`)
    expect(f).toEqual([])
  })

  it('passes safe github.* fields like github.sha', () => {
    const f = check(`name: t\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ github.sha }} \${{ github.repository }}\n`)
    expect(f).toEqual([])
  })

  it('flags multiple expressions in one run block', () => {
    const f = check(`name: t\non: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          echo "\${{ github.event.pull_request.body }}"\n          echo "\${{ github.event.head_commit.message }}"\n`)
    expect(f.length).toBe(2)
  })

  it('flags compound expressions with a safe prefix and untrusted fallback', () => {
    const f = check(`name: t\non: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "\${{ env.DEFAULT || github.event.pull_request.title }}"\n`)
    expect(f.length).toBe(1)
  })

  it('flags untrusted github.ref_name interpolation', () => {
    const f = check(`name: t\non: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "\${{ github.ref_name }}"\n`)
    expect(f.length).toBe(1)
  })

  it('flags untrusted interpolation inside actions/github-script', () => {
    const f = check(`name: t\non: issues\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/github-script@v7\n        with:\n          script: |\n            console.log('\${{ github.event.issue.title }}')\n`)
    expect(f.length).toBe(1)
    expect(f[0].message).toContain('actions/github-script')
  })

  it('accepts event fields that can only hold a number, a hash or a flag', () => {
    const run = (expression: string): number => check(`on: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "\${{ ${expression} }}"\n`).length
    for (const field of ['pull_request.number', 'number', 'pull_request.head.sha', 'issue.number', 'workflow_run.id', 'workflow_run.pull_requests[0].number'])
      expect([field, run(`github.event.${field}`)]).toEqual([field, 0])
    for (const field of ['pull_request.head.ref', 'client_payload.number', 'inputs.sha', 'pull_request.title', 'head_commit.message'])
      expect([field, run(`github.event.${field}`)]).toEqual([field, 1])
  })

  it('points at the script, not at an `env:` that uses the value safely', () => {
    const f = check(`on: pull_request\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          T: \${{ github.head_ref }}\n        run: echo "$T"\n      - run: echo \${{ github.head_ref }}\n`)
    expect(f.map(x => x.line)).toEqual([9])
  })

  const steps = (yaml: string, on = 'issues'): string => `on: ${on}\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n${yaml}`

  it.each([
    ['a step output', '      - id: t\n        run: echo "title=$T" >> $GITHUB_OUTPUT\n        env:\n          T: ${{ github.event.issue.title }}\n      - run: echo "${{ steps.t.outputs.title }}"\n'],
    ['a multi-line output', '      - id: t\n        run: |\n          {\n            echo "body<<EOF"\n            echo "$B"\n            echo EOF\n          } >> "$GITHUB_OUTPUT"\n        env:\n          B: ${{ github.event.issue.body }}\n      - run: echo "${{ steps.t.outputs.body }}"\n'],
    ['the environment of a later step', '      - run: echo "TITLE=${T}" >> $GITHUB_ENV\n        env:\n          T: ${{ github.event.issue.title }}\n      - run: echo "${{ env.TITLE }}"\n'],
    ['the API', '      - id: t\n        run: echo "title=$(gh pr view 1 --json title -q .title)" >> $GITHUB_OUTPUT\n      - run: echo "${{ steps.t.outputs.title }}"\n'],
  ])('follows a value through %s', (_name, yaml) => {
    expect(check(steps(yaml)).map(f => f.severity)).toEqual(['error'])
  })

  it.each([
    ['an output the project decides', '      - id: t\n        run: echo "version=$(cat VERSION)" >> $GITHUB_OUTPUT\n      - run: echo "${{ steps.t.outputs.version }}"\n'],
    ['a value that was cleaned', '      - id: t\n        run: echo "slug=$(echo "$T" | tr -cd a-z)" >> $GITHUB_OUTPUT\n        env:\n          T: ${{ github.event.issue.title }}\n      - run: echo "${{ steps.t.outputs.slug }}"\n'],
    ['a value that refers to itself', '      - run: echo "${{ env.A }}"\n        env:\n          A: ${{ env.A }}\n'],
  ])('accepts %s', (_name, yaml) => {
    expect(check(steps(yaml))).toEqual([])
  })

  it('flags text with line breaks in $GITHUB_ENV', () => {
    const write = (line: string): string => steps(`      - run: |\n          ${line}\n        env:\n          T: \${{ github.event.issue.title }}\n          B: \${{ github.event.issue.body }}\n`)
    expect(check(write('echo "BODY=$B" >> "$GITHUB_ENV"')).map(({ line }) => line)).toEqual([7])
    expect(check(write('echo "TITLE=$T" >> "$GITHUB_ENV"'))).toEqual([])
    expect(check(write('printf "BODY<<$EOF\\n$B\\n$EOF\\n" >> "$GITHUB_ENV"'))).toEqual([])
  })

  it('warns about inputs another workflow passes in', () => {
    const run = '      - run: echo "${{ inputs.name }}"\n'
    expect(check(steps(run, '\n  workflow_dispatch:\n    inputs:\n      name:\n        type: string'))).toEqual([])
    expect(check(steps(run, '\n  workflow_call:\n    inputs:\n      name:\n        type: number'))).toEqual([])
    expect(check(steps(run, '\n  workflow_call:\n    inputs:\n      name:\n        type: string')).map(f => f.severity)).toEqual(['warning'])
  })
})
