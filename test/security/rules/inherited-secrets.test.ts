import { describe, expect, it } from 'bun:test'
import { parseWorkflow } from '../../../src/security/parser'
import { inheritedSecrets } from '../../../src/security/rules/inherited-secrets'

const check = (job: string) => inheritedSecrets.check(parseWorkflow('test.yml', `on: push\njobs:\n  a:\n${job}`)!)

describe('inherited-secrets rule', () => {
  it('flags every secret going to another repository', () => {
    const findings = check('    uses: other/repo/.github/workflows/x.yml@v1\n    secrets: inherit\n')
    expect(findings).toMatchObject([{ severity: 'warning', line: 5 }])
    expect(findings[0]!.message).toContain('`other/repo/.github/workflows/x.yml@v1`')
  })

  it('accepts a workflow of the same repository, and named secrets', () => {
    expect(check('    uses: ./.github/workflows/x.yml\n    secrets: inherit\n')).toEqual([])
    expect(check('    uses: other/repo/.github/workflows/x.yml@v1\n    secrets:\n      KEY: x\n')).toEqual([])
  })
})
