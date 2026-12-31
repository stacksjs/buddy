import { describe, expect, it } from 'bun:test'
import { issueRepositoryKey, issueUrl, parseIssueUrl, sameIssue } from '../src/index'

describe('Azure Boards work item references', () => {
  it('resolves modern and legacy links to one project-scoped reference', () => {
    const current = parseIssueUrl('https://dev.azure.com/Atlas/Field%20Notes/_workitems/edit/42')
    const legacy = parseIssueUrl('https://atlas.visualstudio.com/field%20notes/_workitems/edit/42')
    expect(current).toEqual({ tracker: 'azure-devops', host: 'dev.azure.com', repository: 'atlas/field notes', number: 42 })
    expect(legacy).toEqual(current)
    if (!current || !legacy) throw new Error('Azure work item link did not resolve')
    expect(issueRepositoryKey(current)).toBe('azure-devops:dev.azure.com/atlas/field notes')
    expect(issueUrl(current)).toBe('https://dev.azure.com/atlas/field%20notes/_workitems/edit/42')
    expect(sameIssue(current, legacy)).toBe(true)
  })

  it('rejects addresses outside Azure Boards and ambiguous project paths', () => {
    for (const url of [
      'https://dev.azure.com.example.com/atlas/notes/_workitems/edit/42',
      'https://dev.azure.com/atlas/notes%2Fprivate/_workitems/edit/42',
      'https://dev.azure.com/atlas/notes/_workitems/edit/0',
      'https://dev.azure.com/atlas/notes/_workitems/edit/42?project=other',
      'https://dev.azure.com/atlas/_workitems/edit/42',
    ]) expect(parseIssueUrl(url)).toBeNull()
  })
})
