import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { hasOnlyPairedSurrogates, isValidGitRefName, SecretRequestStore, ThreadMetadataMutationStore, validateWorktreeHandoffInput } from '../src/agent-self-mcp'

test('renames a thread once for each request', () => {
  using db = new Database(':memory:')
  const metadata = new ThreadMetadataMutationStore(db)
  const request = { clientRequestId: 'req-1', sessionId: 5, action: 'rename' as const }
  expect(metadata.apply({ ...request, title: 'Fix CI flake' })).toMatchObject({ title: 'Fix CI flake', replayed: false })
  expect(metadata.apply({ ...request, title: 'Different title' })).toMatchObject({ title: 'Fix CI flake', replayed: true })
  expect(hasOnlyPairedSurrogates('Hello \u{1F44B}')).toBe(true)
  expect(hasOnlyPairedSurrogates('Bad \uD800 surrogate')).toBe(false)
})

test('checks the branch of a worktree handoff', () => {
  expect(isValidGitRefName('feat/t3-parity')).toBe(true)
  expect(isValidGitRefName('../escape')).toBe(false)
  expect(validateWorktreeHandoffInput({ branch: 'feat/t3-parity', startFromOrigin: true })).toEqual({
    branch: 'feat/t3-parity', baseRef: null, startFromOrigin: true, runSetupScript: true,
  })
})

test('hands a requested secret over once and never describes its value', () => {
  const secrets = new SecretRequestStore()
  const request = secrets.create({ sessionId: 5, name: 'STRIPE_KEY', reason: 'Run billing test' })
  expect(request.pageUrl).toBe(`/secrets/request/${request.id}`)
  expect(JSON.stringify(secrets.fulfill(request.id, 'sk_test_supersecret'))).not.toContain('sk_test_supersecret')
  expect(secrets.consume(request.id)).toEqual({ name: 'STRIPE_KEY', value: 'sk_test_supersecret' })
  expect(secrets.consume(request.id)).toBeNull()
})
