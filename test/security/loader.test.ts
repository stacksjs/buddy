import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audit } from '../../src/security/engine'
import { loadWorkflowFiles, loadWorkflows } from '../../src/security/loader'

const VALID = `name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: bun test
`

/**
 * The loader is the front door of every `buddy security` audit — `audit()`
 * begins with it — and had 0% function coverage: the rules are tested
 * against hand-built fixtures, so a discovery bug (a skipped extension, a
 * traversed subdirectory) would fail every audit while every test stayed
 * green.
 */
describe('workflow loader', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0)
      cleanups.pop()?.()
  })

  /** A temp repo root, removed after the test. */
  function root(): string {
    const dir = mkdtempSync(join(tmpdir(), 'buddy-loader-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    return dir
  }

  it('success case - finds yml and yaml, and nothing else', async () => {
    const dir = root()
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), VALID)
    writeFileSync(join(dir, '.github', 'workflows', 'release.yaml'), VALID)
    writeFileSync(join(dir, '.github', 'workflows', 'README.md'), '# not a workflow')

    const workflows = await loadWorkflows(dir)

    expect(workflows.map(workflow => workflow.file).sort()).toEqual([
      '.github/workflows/ci.yml',
      '.github/workflows/release.yaml',
    ])
    expect(workflows[0].raw).toContain('runs-on')
  })

  it('edge case - subdirectories are not traversed', async () => {
    // GitHub itself only loads top-level files; a nested yml is a composite
    // action or a template, not a triggered workflow.
    const dir = root()
    mkdirSync(join(dir, '.github', 'workflows', 'templates'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), VALID)
    writeFileSync(join(dir, '.github', 'workflows', 'templates', 'nested.yml'), VALID)

    const workflows = await loadWorkflows(dir)

    expect(workflows.map(workflow => workflow.file)).toEqual(['.github/workflows/ci.yml'])
  })

  it('edge case - a repository without workflows loads as empty', async () => {
    expect(await loadWorkflows(root())).toEqual([])
  })

  it('failure case - an audit fails on a workflow nobody can read', async () => {
    const dir = root()
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(dir, '.github', 'workflows', 'broken.yml'), 'on: push\njobs:\n  a: [unclosed\n')
    writeFileSync(join(dir, '.github', 'workflows', 'empty.yml'), '\n')

    const result = await audit(dir)

    expect(result.failed).toBe(true)
    expect(result.findings.map(finding => `${finding.ruleId} ${finding.file}`)).toEqual(['unreadable-workflow .github/workflows/broken.yml'])
    expect((await audit(dir, { ignore: ['unreadable-workflow'] })).failed).toBe(false)
  })

  it('success case - checks the actions of the repository as well', async () => {
    const dir = root()
    const action = 'runs:\n  using: composite\n  steps:\n    - run: echo "${{ inputs.name }} ${{ github.head_ref }}"\n      shell: bash\n    - uses: other/action@v1\n'
    for (const path of ['.github/actions/setup', 'tools/publish', 'node_modules/x']) {
      mkdirSync(join(dir, path), { recursive: true })
      writeFileSync(join(dir, path, 'action.yml'), action)
    }

    const { findings, workflows } = await audit(dir)
    expect(workflows.map(({ file, kind }) => [file, kind])).toEqual([['tools/publish/action.yml', 'action'], ['.github/actions/setup/action.yml', 'action']])
    // What GitHub runs is checked whatever the configuration leaves out.
    expect((await loadWorkflowFiles(dir, ['tools/**', '.github/**'])).workflows.map(({ file }) => file)).toEqual(['.github/actions/setup/action.yml'])
    expect(findings.filter(f => f.file.startsWith('tools')).map(f => [f.ruleId, f.severity, f.line])).toEqual([
      ['unpinned-action', 'warning', 6],
      ['bash-injection', 'warning', 4],
      ['bash-injection', 'error', 4],
    ])
    expect(findings[1]!.message).toStartWith('Action, step 1')
  })
})
