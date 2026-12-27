import { expect, test } from 'bun:test'
import { suggestNextPrompts } from '../src/prompt-suggestions'

test('suggests only what the last turn gives a reason for', () => {
  const turn = { failed: false, changedFiles: false, hasPullRequest: false }
  expect(suggestNextPrompts(turn)).toEqual([])
  expect(suggestNextPrompts({ ...turn, changedFiles: true }).at(-1)).toContain('open a pull request')
  expect(suggestNextPrompts({ ...turn, changedFiles: true, hasPullRequest: true }).at(-1)).toContain('Push these changes')
  expect(suggestNextPrompts({ ...turn, failed: true })).toEqual(['Find out why the last turn failed and try again'])
})
