import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  normalizeQuestionTopic,
  renameEnvironmentEverywhere,
} from '../src/thread-capabilities'

describe('question topics and environment rename', () => {
  test('normalizes concise topic pill labels for structured agent questions', () => {
    expect(normalizeQuestionTopic({ topic: 'Database migration strategy?' })).toBe('Database migration strategy')
    expect(normalizeQuestionTopic({ header: 'Choose deployment target for production staging cluster' })).toBe('Choose deployment target for')
    expect(normalizeQuestionTopic({ question: '' })).toBe('Question')
  })

  test('renames an environment everywhere while enforcing uniqueness', () => {
    const result = renameEnvironmentEverywhere({
      environments: [
        { id: 'env-1', name: 'Staging' },
        { id: 'env-2', name: 'Production' },
      ],
      environmentOverrides: { 'env-1': { theme: 'dark' } },
      bookmarks: [
        { id: 'b1', environmentId: 'env-1', environmentName: 'Staging' },
        { id: 'b2', environmentId: 'env-2', environmentName: 'Production' },
      ],
    }, 'env-1', 'QA Cluster')

    expect(result.previousName).toBe('Staging')
    expect(result.newName).toBe('QA Cluster')
    expect(result.updatedBookmarks).toBe(1)
    expect(result.preservedOverride).toBe(true)
    expect(result.snapshot.bookmarks?.[0]?.environmentName).toBe('QA Cluster')
    expect(() => renameEnvironmentEverywhere(result.snapshot, 'env-1', 'production')).toThrow('already exists')
  })
})
