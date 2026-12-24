import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test'
import { rebasePullRequest } from '../bin/commands/rebase'
import { Buddy } from '../src/buddy'
import { InMemoryProvider } from './git/in-memory-provider'

const config = { repository: { provider: 'github', owner: 'acme', name: 'app' } } as const

async function providerWith(head: string): Promise<{ provider: InMemoryProvider, number: number }> {
  const provider = new InMemoryProvider()
  await provider.createBranch(head, 'main')
  const { number } = await provider.createPullRequest({ title: 'Update', body: '', head, base: 'main' })
  return { provider, number }
}

describe('rebasePullRequest', () => {
  const refresh = spyOn(Buddy.prototype, 'refreshPullRequest')
  afterEach(() => refresh.mockReset())
  afterAll(() => refresh.mockRestore())

  it('success case - says how it went, in this process', async () => {
    refresh.mockResolvedValue('current')
    const { provider, number } = await providerWith('buddy/update-react')

    expect(await rebasePullRequest(config, provider, number)).toBe('current')
    expect(refresh.mock.calls[0]![2]).toEqual({ force: false })
  })

  it('failure case - leaves what is not Buddy\'s alone', async () => {
    const { provider, number } = await providerWith('feature/login')

    await expect(rebasePullRequest(config, provider, number)).rejects.toThrow('not a pull request of Buddy\'s (branch: feature/login)')
    await expect(rebasePullRequest(config, provider, 999)).rejects.toThrow('Could not find open pull request #999')
    expect(refresh).not.toHaveBeenCalled()
  })
})
