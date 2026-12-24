import type { ConversationComment, GitProvider, ReviewThread } from '../src/git/provider'
import type { ReviewFinding } from '../src/review/findings'
import { describe, expect, it } from 'bun:test'
import { createLearning, DEFAULT_LEARNINGS_FILE, parseLearnings, selectLearnings } from '../src/ai/learnings'
import { proposeLearning } from '../src/commands/learning'
import { NO_CAPABILITIES } from '../src/git/provider'
import { dismissFinding } from '../src/review/dismiss'
import { emptyReviewState, findingMarker, serializeReviewState } from '../src/review/marker'
import { trackFinding } from '../src/review/tracking'
import { Logger } from '../src/utils/logger'
import { InMemoryProvider } from './git/in-memory-provider'

const FINDING: ReviewFinding = { path: 'app/[id]/page.ts', line: 3, severity: 'major', category: 'correctness', message: 'The id is\nnever checked.' }
const tracked = trackFinding(FINDING, new Map())
const BOT = 'github-actions[bot]'

function stub(options: { opener?: Partial<ConversationComment>, threads?: Partial<ReviewThread>[], refuses?: boolean, hasState?: boolean } = {}) {
  const closed: string[] = []
  const body = `**major** The id is never checked.\n${findingMarker(tracked.id)}`
  const provider = {
    capabilities: () => ({ ...NO_CAPABILITIES, reviewThreads: true, comments: true }),
    listConversation: async () => [
      { id: 9, author: BOT, body, ...options.opener },
      { id: 10, author: 'maintainer', body: '@buddy dismiss' },
    ],
    listReviewThreads: async () => (options.threads ?? [{}]).map((thread, index) => ({
      id: `t${index}`,
      isResolved: false,
      path: FINDING.path,
      authorLogins: [BOT, 'maintainer'],
      body,
      ...thread,
    })),
    resolveReviewThread: async (_pr: number, id: string) => {
      if (options.refuses)
        return false
      closed.push(id)
      return true
    },
    listOwnComments: async () => options.hasState === false ? [] : [serializeReviewState({ ...emptyReviewState(), findings: [tracked] })],
  } as unknown as GitProvider

  const dismiss = (reason: string) => dismissFinding({ provider, prNumber: 7, threadId: 9, path: FINDING.path, reason, logger: Logger.silent() })
  return { closed, dismiss }
}

describe('dismissFinding', () => {
  it('success case - closes the thread and words what was learned', async () => {
    const { closed, dismiss } = stub()
    const { isFinding, isClosed, learning } = await dismiss('the router\nchecks it')

    expect({ isFinding, isClosed, closed }).toEqual({ isFinding: true, isClosed: true, closed: ['t0'] })
    expect(learning).toMatchObject({
      kind: 'dismissal',
      text: 'The finding "The id is never checked." (correctness) was dismissed: the router checks it',
      source: { pr: 7, comment: 9 },
    })
  })

  it('success case - applies to that file only, brackets and all', async () => {
    const { learning } = await stub().dismiss('the router checks it')

    expect(selectLearnings([learning!], ['app/[id]/page.ts'])).toHaveLength(1)
    expect(selectLearnings([learning!], ['app/i/page.ts'])).toHaveLength(0)
  })

  it('edge case - learns nothing without a reason', async () => {
    const { closed, dismiss } = stub()

    expect(await dismiss('  ')).toEqual({ isFinding: true, isClosed: true })
    expect(closed).toEqual(['t0'])
  })

  it('edge case - leaves other threads alone, and one that is closed already', async () => {
    const { closed, dismiss } = stub({ threads: [
      { isResolved: true },
      { body: `other ${findingMarker('zzz')}` },
      { authorLogins: ['alice'] },
    ] })

    expect((await dismiss('')).isClosed).toBe(true)
    expect(closed).toEqual([])
  })

  it('edge case - still records the reason when the finding is no longer tracked', async () => {
    const { learning } = await stub({ hasState: false }).dismiss('the router checks it')

    expect(learning!.text).toBe('A finding was dismissed: the router checks it')
  })

  it('failure case - somebody else\'s thread is not a finding, even with a copied marker', async () => {
    for (const opener of [{ author: 'alice' }, { body: 'No marker here' }]) {
      const { closed, dismiss } = stub({ opener })
      expect(await dismiss('no')).toEqual({ isFinding: false, isClosed: false })
      expect(closed).toEqual([])
    }
  })

  it('failure case - says when the thread stayed open, and keeps credentials out of the file', async () => {
    const token = ['ghp_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('')
    const { isClosed, learning } = await stub({ refuses: true }).dismiss(`it uses ${token}`)

    expect(isClosed).toBe(false)
    expect(learning!.text).not.toContain(token)
  })
})

describe('proposeLearning', () => {
  const learn = (provider: InMemoryProvider, text: string, source = 7) =>
    proposeLearning({ provider, baseBranch: 'main', learning: createLearning(text), source })
  const texts = async (provider: InMemoryProvider, branch: string): Promise<string[]> =>
    parseLearnings(await provider.getFileContent(DEFAULT_LEARNINGS_FILE, branch)).map(({ text }) => text)

  async function setUp(content?: string): Promise<InMemoryProvider> {
    const provider = new InMemoryProvider()
    await provider.commitChanges('main', 'start', [{ path: 'a.ts', content: '', type: 'create' }])
    if (content !== undefined)
      await provider.commitChanges('main', 'learn', [{ path: DEFAULT_LEARNINGS_FILE, content, type: 'create' }])
    return provider
  }

  it('success case - collects what one pull request taught in one pull request', async () => {
    const provider = await setUp()
    const first = await learn(provider, 'one')
    const second = await learn(provider, 'two')
    const other = await learn(provider, 'three', 8)

    expect(first.updated).toBe(false)
    expect(second).toMatchObject({ updated: true, pullRequest: { number: first.pullRequest.number } })
    expect(second.pullRequest.body).toContain('> one')
    expect(second.pullRequest.body).toContain('> two')
    expect(await texts(provider, second.pullRequest.head)).toEqual(['one', 'two'])
    expect(await texts(provider, other.pullRequest.head)).toEqual(['three'])
    expect(await texts(provider, 'main')).toEqual([])
  })

  it('success case - keeps what is in the file, comments included', async () => {
    const existing = `# by hand\n${JSON.stringify(createLearning('old'))}`
    const provider = await setUp(existing)
    const { pullRequest } = await learn(provider, 'new')

    expect(await provider.getFileContent(DEFAULT_LEARNINGS_FILE, pullRequest.head)).toStartWith(`${existing}\n{`)
    expect(await texts(provider, pullRequest.head)).toEqual(['old', 'new'])
  })

  it('edge case - says the same thing once', async () => {
    const provider = await setUp()
    await learn(provider, 'one')
    const { pullRequest } = await learn(provider, 'one')

    expect(await texts(provider, pullRequest.head)).toEqual(['one'])
  })

  it('failure case - what a closed pull request proposed does not come back', async () => {
    const provider = await setUp()
    const { pullRequest } = await learn(provider, 'turned down')
    await provider.closePullRequest(pullRequest.number)
    const next = await learn(provider, 'better')

    expect(next.pullRequest.number).not.toBe(pullRequest.number)
    expect(await texts(provider, next.pullRequest.head)).toEqual(['better'])
  })
})
