import type { FileChange } from '../src/types'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GitHubProvider } from '../src/git/github-provider'

describe('No-op commit prevention', () => {
  const originalCwd = process.cwd()
  let tempDir = ''

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'buddy-noop-commit-'))
    process.chdir(tempDir)
  })

  afterEach(() => {
    process.chdir(originalCwd)
    rmSync(tempDir, { recursive: true, force: true })
  })

  const filesChanged: FileChange[] = [
    { path: 'test-package.json', content: '{"name":"test-package"}', type: 'update' },
  ]

  it('does not fall back to an API create when an update target is missing from base', async () => {
    const prov = new GitHubProvider('token', 'owner', 'repo', true) as any
    const commands: Array<{ cmd: string, args: string[] }> = []
    let apiCalled = false

    prov.runCommand = async (command: string, args: string[]) => {
      commands.push({ cmd: command, args })
      if (command === 'git' && args[0] === 'cat-file')
        throw new Error('missing from base')
      return ''
    }
    prov.apiRequest = async () => {
      apiCalled = true
      return {}
    }

    await expect(prov.commitChanges('buddy/test-branch', 'test message', filesChanged)).rejects.toThrow(
      'Refusing to create missing update target: test-package.json',
    )

    expect(apiCalled).toBeFalse()
    expect(commands.some(command => command.args[0] === 'add')).toBeFalse()
  })

  it('skips API commit when new tree equals current tree (API fallback path)', async () => {
    const prov = new GitHubProvider('token', 'owner', 'repo', true) as any
    const apiCalls: Array<{ endpoint: string, data: any }> = []
    // Force API path by making git fail
    prov.runCommand = async () => {
      throw new Error('simulated git failure')
    }
    prov.apiRequest = async (endpoint: string, data?: any) => {
      apiCalls.push({ endpoint, data })
      if (endpoint.startsWith('GET /repos/') && endpoint.includes('/git/ref/heads/'))
        return { object: { sha: 'sha-current' } }
      if (endpoint.startsWith('GET /repos/') && endpoint.includes('/git/commits/'))
        return { sha: 'sha-current', tree: { sha: 'tree-current' } }
      if (endpoint.startsWith('POST /repos/') && endpoint.includes('/git/trees')) {
        if (data && Array.isArray(data.tree) && data.tree.length === 0)
          return { sha: 'tree-current' }
        return { sha: 'tree-new' }
      }
      if (endpoint.startsWith('POST /repos/') && endpoint.includes('/git/blobs'))
        return { sha: 'blob-sha' }
      if (endpoint.startsWith('POST /repos/') && endpoint.includes('/git/commits'))
        return { sha: 'commit-new' }
      if (endpoint.startsWith('PATCH /repos/') && endpoint.includes('/git/refs/heads/'))
        return { object: { sha: 'sha-updated' } }
      return {}
    }

    // Use empty tree change (no files) to trigger same-tree behavior
    await prov.commitChanges('buddy/test-branch', 'test message', [])

    // Ensure we did NOT create commit nor update ref
    const createdCommit = apiCalls.some(c => c.endpoint.includes('/git/commits') && c.endpoint.startsWith('POST'))
    const updatedRef = apiCalls.some(c => c.endpoint.includes('/git/refs/heads/') && c.endpoint.startsWith('PATCH'))

    expect(createdCommit).toBeFalse()
    expect(updatedRef).toBeFalse()
  })
})
