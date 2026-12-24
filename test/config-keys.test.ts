import type { BuddyConfig } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { defaultConfig } from '../src/config'
import { findUnknownKeys, findWrongTypes } from '../src/config-keys'
import { validateConfig } from '../src/config-validation'

const of = (config: object): BuddyConfig => config as BuddyConfig

describe('keys of the configuration', () => {
  it('success case - knows every default', () => {
    expect(findUnknownKeys(defaultConfig)).toEqual([])
    expect(findWrongTypes(defaultConfig)).toEqual([])
  })

  it('failure case - names a setting there is none of, and the one that was meant', () => {
    expect(findUnknownKeys(of({
      package: { strategy: 'all' },
      packages: { stratgey: 'all', groups: [{ name: 'a', patterns: ['a'], pattern: 'b' }] },
      ai: { review: { colour: 'red' } },
    }))).toEqual([
      { path: 'package', message: 'is not a setting and has no effect; did you mean `packages`?' },
      { path: 'packages.stratgey', message: 'is not a setting and has no effect; did you mean `strategy`?' },
      { path: 'packages.groups[0].pattern', message: 'is not a setting and has no effect; did you mean `patterns`?' },
      { path: 'ai.review.colour', message: 'is not a setting and has no effect' },
    ])
  })

  it('edge case - leaves names people choose alone', () => {
    expect(findUnknownKeys(of({
      $schema: 'https://example.test/schema.json',
      packages: { pin: { react: '18.2.0' } },
      registries: { npmScopes: { '@acme': 'https://npm.acme.test' }, docker: { 'ghcr.io': {} } },
      analysis: { tools: { shellcheck: false } },
    }))).toEqual([])
  })

  it.each([
    [{ ai: { allowUnisolatedCommands: 'yes' } }, 'ai.allowUnisolatedCommands', 'expected a boolean, got "yes"'],
    [{ gates: { postMerge: { changelog: 'CHANGELOG.md' } } }, 'gates.postMerge.changelog', 'expected an object, got "CHANGELOG.md"'],
    [{ pullRequest: { titleFormat: 3 } }, 'pullRequest.titleFormat', 'expected a string, got 3'],
    [{ workflows: { templates: { daily: 1 } } }, 'workflows.templates.daily', 'expected a boolean, got 1'],
    [{ packages: { detectResolutionDrift: 'no' } }, 'packages.detectResolutionDrift', 'expected a boolean, got "no"'],
  ])('failure case - %j has a value of the wrong type', (config, path, message) => {
    expect(validateConfig(of(config))).toContainEqual({ path, message })
  })

  it('edge case - says once what is wrong with a value', () => {
    expect(validateConfig(of({ verbose: 'yes', packages: { groups: [{ name: 'a', patterns: [3] }] } })).map(issue => issue.path))
      .toEqual(['verbose', 'packages.groups[0].patterns[0]'])
  })
})
