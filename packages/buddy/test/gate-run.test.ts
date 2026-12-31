import type { CheckRunResult } from '../src/git/provider'
import type { BuddyConfig } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { runGateChecks } from '../src/gates'
import { Logger } from '../src/utils/logger'
import { InMemoryProvider } from './git/in-memory-provider'

class CheckRunProvider extends InMemoryProvider {
  readonly checks: Array<{ name: string, sha: string, result: CheckRunResult }> = []

  constructor() {
    super({ checkRuns: true })
  }

  override async createCheckRun(name: string, sha: string, result: CheckRunResult): Promise<void> {
    this.checks.push({ name, sha, result })
  }
}

const config: BuddyConfig = { gates: { titleFormat: 'error' } }

async function gate(title: string, options: { dryRun?: boolean, provider?: InMemoryProvider } = {}) {
  const provider = options.provider ?? new CheckRunProvider()
  await provider.createBranch('topic', 'main')
  const { number } = await provider.createPullRequest({ title, body: 'Explains what changes and why it does.', head: 'topic', base: 'main' })
  return { provider, run: await runGateChecks({ config, provider, number, logger: Logger.silent(), ...(options.dryRun ? { dryRun: true } : {}) }) }
}

describe('runGateChecks', () => {
  it('success case - publishes a check branch protection can require', async () => {
    const { provider, run } = await gate('feat: add login')

    expect(run).toMatchObject({ isBlocking: false, isPublished: true })
    expect((provider as CheckRunProvider).checks).toMatchObject([{ name: 'buddy/gates', result: { conclusion: 'success' } }])
  })

  it('failure case - a gate that must pass blocks', async () => {
    const { provider, run } = await gate('Some changes')

    expect(run.isBlocking).toBe(true)
    expect((provider as CheckRunProvider).checks[0]?.result.conclusion).toBe('failure')
  })

  it('edge case - says what it found without publishing on a dry run or where there are no checks', async () => {
    const dry = await gate('Some changes', { dryRun: true })
    expect(dry.run).toMatchObject({ isBlocking: true, isPublished: false })
    expect((dry.provider as CheckRunProvider).checks).toEqual([])

    expect((await gate('Some changes', { provider: new InMemoryProvider() })).run).toMatchObject({ isBlocking: true, isPublished: false })
  })

  it('failure case - a pull request there is none of', async () => {
    await expect(runGateChecks({ config, provider: new InMemoryProvider(), number: 404, logger: Logger.silent() })).rejects.toThrow('#404 is not open')
  })
})
