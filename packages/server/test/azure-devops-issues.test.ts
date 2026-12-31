import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { readAzureDevOpsIssue, readAzureDevOpsOlderComments } from '../src/azure-devops-issues'
import type { AzureDevOpsIssueRepository } from '../src/issue-repositories'
import { fixtureAzureCli, fixtureAzureCommentRequests } from './fixtures/azure-cli'

test('orders Azure work item revisions with comments, keeps page boundaries, and preserves discussion after a partial read', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-azure-history-'))
  const before = process.env.PATH
  const azure = fixtureAzureCli(directory, directory)
  const restoreAzure = fixtureAzureCommentRequests(azure)
  process.env.PATH = [directory, before].join(delimiter)
  const target: AzureDevOpsIssueRepository = {
    key: 'azure-devops:dev.azure.com/atlas/field notes', path: directory, tracker: 'azure-devops', host: 'dev.azure.com',
    name: 'atlas/field notes', organization: 'atlas', project: 'Field Notes',
    workspace: { id: 2, profileId: 1, path: directory, trusted: true },
  }
  try {
    const issue = await readAzureDevOpsIssue(target, 42, '', AbortSignal.timeout(30_000))
    expect(issue.activity.map(item => item.body ?? item.label)).toEqual([
      'changed status to Doing', 'Latest board note.', 'closed the work item as Shipped', 'renamed the work item to Restore field notes',
      'reopened the work item as Doing', 'removed label Draft', 'added label Mobile', 'unassigned Sam', 'assigned Riley',
    ])
    expect(issue.activity[2]?.dateLabel).toBe('Nov 20, 2026')
    expect(issue.activity[2]?.author).toBe('Fixture Editor')
    expect(issue.activityDegraded).toBe(false)

    const previous = await readAzureDevOpsIssue(target, 42, issue.olderActivity, AbortSignal.timeout(30_000))
    expect(previous.activity.map(item => item.body ?? item.label)).toEqual(['Earlier board note.', 'changed status to Doing'])
    expect(previous.olderActivity).toBe('')

    const fragment = await readAzureDevOpsOlderComments(target, 42, issue.olderActivity, AbortSignal.timeout(30_000))
    expect(fragment.items.map(item => item.body)).toEqual(['Earlier board note.'])
    expect(fragment.older).toBe('')
    await expect(readAzureDevOpsOlderComments(target, 99, issue.olderActivity, AbortSignal.timeout(30_000)))
      .rejects.toThrow('unavailable in the selected Azure DevOps project')

    writeFileSync(azure.historyFailure, '')
    const partial = await readAzureDevOpsIssue(target, 42, '', AbortSignal.timeout(30_000))
    expect(partial.activityAvailable).toBe(true)
    expect(partial.activityDegraded).toBe(true)
    expect(partial.activity.map(item => item.body ?? item.label)).toEqual(['changed status to Doing', 'Latest board note.'])
  }
  finally {
    process.env.PATH = before
    restoreAzure()
    rmSync(directory, { recursive: true, force: true })
  }
}, 90_000)
