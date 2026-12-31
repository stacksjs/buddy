import type { AiClient, AiResponse } from '../src/ai/types'
import type { GitProvider } from '../src/git/provider'
import type { PullRequest } from '../src/types'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectChangedFiles, runStackedTouch, stackedBranchName, verifyChanges } from '../src/agent/stacked'
import { FINISHING_TOUCHES } from '../src/agent/tasks'
import { emptyReviewState, findingMarker, serializeReviewState } from '../src/review/marker'
import { InMemoryProvider } from './git/in-memory-provider'
import { Logger } from '../src/utils/logger'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'buddy-stack-'))
  await run(['git', 'init', '-q'], root)
  await run(['git', 'config', 'user.email', 'test@example.test'], root)
  await run(['git', 'config', 'user.name', 'Test'], root)
  await writeFile(join(root, 'seed.txt'), 'seed\n')
  await run(['git', 'add', '-A'], root)
  await run(['git', 'commit', '-qm', 'seed'], root)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function run(command: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(command, { cwd, stdout: 'ignore', stderr: 'ignore' })
  await proc.exited
}

function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 42,
    title: 'feat: add the thing',
    body: '',
    head: 'contributor/feature',
    base: 'main',
    state: 'open',
    url: 'https://git.test/pull/42',
    createdAt: new Date(),
    updatedAt: new Date(),
    author: 'contributor',
    reviewers: [],
    assignees: [],
    labels: [],
    draft: false,
    ...overrides,
  }
}

/** A client whose agent run ends at once, after writing `edit` to the seed file if given. */
function stubClient(stopReason: 'end' | 'refusal' = 'end', edit?: string): AiClient {
  return {
    provider: 'anthropic',
    model: 'test',
    tokensUsed: 0,
    async complete(): Promise<AiResponse> {
      if (edit !== undefined)
        await writeFile(join(root, 'seed.txt'), edit)
      return {
        text: 'done',
        toolCalls: [],
        stopReason,
        usage: { inputTokens: 1, outputTokens: 1 },
        model: 'test',
      }
    },
  }
}

describe('changed-file detection', () => {
  it('success case - reports a modified file', async () => {
    await writeFile(join(root, 'seed.txt'), 'edited\n')

    expect(await detectChangedFiles(root)).toEqual(['seed.txt'])
  })

  it('success case - reports an untracked file the agent created', async () => {
    await writeFile(join(root, 'new.ts'), 'export const x = 1\n')

    expect(await detectChangedFiles(root)).toContain('new.ts')
  })

  it('failure case - never reports a deletion', async () => {
    // Removing a contributor's file is a far larger claim than editing it, and
    // a finishing touch has no business making it.
    await rm(join(root, 'seed.txt'))

    expect(await detectChangedFiles(root)).toEqual([])
  })

  it('edge case - a clean tree has no changes', async () => {
    expect(await detectChangedFiles(root)).toEqual([])
  })

  it('edge case - a non-repository yields nothing rather than throwing', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'buddy-nongit-'))
    try {
      expect(await detectChangedFiles(outside)).toEqual([])
    }
    finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('verification', () => {
  it('failure case - a repository with no test script declined, not failed', async () => {
    // Treating the two the same would downgrade every finishing touch in every
    // untested repository.
    await writeFile(join(root, 'package.json'), '{"name":"x"}')

    expect(await verifyChanges(root)).toEqual({ ran: false, passed: false, output: '' })
  })

  it('failure case - what npm init writes is no test script', async () => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }))
    expect((await verifyChanges(root)).ran).toBe(false)
  })

  it('failure case - no package.json means nothing to run', async () => {
    expect((await verifyChanges(root)).ran).toBe(false)
  })

  it('success case - a passing command verifies', async () => {
    const result = await verifyChanges(root, ['true'], { allowUnisolatedCommands: true })

    expect(result).toMatchObject({ ran: true, passed: true })
  })

  it('failure case - a failing command does not verify', async () => {
    const result = await verifyChanges(root, ['false'], { allowUnisolatedCommands: true })

    expect(result).toMatchObject({ ran: true, passed: false })
  })

  it('success case - captures output for the comment', async () => {
    const result = await verifyChanges(root, ['sh', '-c', 'echo "1 test failed"; exit 1'], { allowUnisolatedCommands: true })

    expect(result.output).toContain('1 test failed')
  })
})

describe('stacked branch naming', () => {
  it('success case - names the branch after the pull request it stacks on', () => {
    expect(stackedBranchName(pr(), 'docstrings')).toBe('contributor/feature-buddy-docstrings')
  })
})

describe('stacked delivery', () => {
  it('leaves out what was already different before the run', async () => {
    await writeFile(join(root, 'mine.txt'), 'work in progress\n')
    const result = await runStackedTouch({
      provider: await provider(),
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.changedFiles).toEqual(['seed.txt'])
  })

  async function provider(): Promise<GitProvider> {
    const memory = new InMemoryProvider({ draftPullRequests: true })
    await memory.createBranch('contributor/feature', 'main')
    return memory
  }

  it('success case - nothing changed reports exactly that', async () => {
    const result = await runStackedTouch({
      provider: await provider(),
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient(),
      workspace: root,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('none')
    expect(result.changedFiles).toEqual([])
  })

  it('success case - a verified change opens a stacked pull request', async () => {

    const memory = await provider()
    const result = await runStackedTouch({
      provider: memory,
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited by the agent\n'),
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('stacked-pr')
    expect(result.verified).toBe(true)
    // Targeting the contributor's branch, not the base: merging it adds the
    // change to their pull request rather than to main.
    expect(result.pullRequest?.base).toBe('contributor/feature')
    expect(result.pullRequest?.head).toBe('contributor/feature-buddy-docstrings')
  })

  it('failure case - failing tests degrade to suggestions, not a branch', async () => {
    // A stacked PR that does not build is worse than a comment, because it
    // looks finished.

    const result = await runStackedTouch({
      provider: await provider(),
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      testCommand: ['sh', '-c', '! grep -q edited seed.txt'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('suggestions')
    expect(result.verified).toBe(false)
    expect(result.comment).toContain('starting point')
  })

  it('edge case - tests that failed all along do not count against the change', async () => {
    const memory = await provider()
    const result = await runStackedTouch({
      provider: memory,
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      // Leaves something behind both times, as test runs do.
      testCommand: ['sh', '-c', 'echo x >> seed.txt; echo x > report.txt; exit 1'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result).toMatchObject({ mode: 'stacked-pr', verified: false })
    expect(result.comment).toContain('already failed without this change, so this is unverified')
    expect(await memory.getFileContent('seed.txt', 'contributor/feature-buddy-docstrings')).toBe('edited\n')
    expect(await readFile(join(root, 'seed.txt'), 'utf8')).toBe('edited\nx\n')
    expect((await Bun.$`git stash list`.cwd(root).text())).toBe('')
  })

  it('success case - publishes the deletions and modes the tests ran with', async () => {
    const memory = await provider()
    await memory.commitChanges('contributor/feature', 'seed', [{ path: 'seed.txt', type: 'create', content: 'seed\n' }], 'main')
    const committed = spyOn(memory, 'commitChanges')
    const result = await runStackedTouch({
      provider: memory,
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: { ...stubClient(), complete: async (request) => {
        await rm(join(root, 'seed.txt'))
        await writeFile(join(root, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 })
        return stubClient().complete(request)
      } },
      workspace: root,
      testCommand: ['test', '!', '-e', 'seed.txt'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result).toMatchObject({ mode: 'stacked-pr', verified: true })
    expect(result.pullRequest!.body).toContain('- `seed.txt` (deleted)')
    expect(committed.mock.calls[0]![2]).toEqual([
      { path: 'seed.txt', type: 'delete', content: '' },
      { path: 'run.sh', type: 'create', content: '#!/bin/sh\n', executable: true },
    ])
  })

  it('failure case - opens no branch for a change it can only publish in part', async () => {
    const result = await runStackedTouch({
      provider: await provider(),
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: { ...stubClient(), complete: async (request) => {
        await symlink('seed.txt', join(root, 'link.txt'))
        return stubClient().complete(request)
      } },
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('suggestions')
    expect(result.comment).toContain('only commit ordinary files and this also changes `link.txt`')
  })

  it('success case - an unverifiable repository still stacks, and says so', async () => {

    const result = await runStackedTouch({
      provider: await provider(),
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('stacked-pr')
    expect(result.comment).toContain('unverified')
  })

  it('failure case - a suggestion-only touch never opens a branch', async () => {
    // `plan` produces a plan, not an implementation.

    const result = await runStackedTouch({
      provider: await provider(),
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.plan,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('suggestions')
  })

  it('failure case - a provider error falls back to suggestions', async () => {
    // The work is done; losing it because a branch could not be pushed would
    // waste it.

    const broken = await provider()
    broken.createBranch = async () => {
      throw new Error('protected branch')
    }

    const result = await runStackedTouch({
      provider: broken,
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.mode).toBe('suggestions')
    expect(result.changedFiles).toEqual(['seed.txt'])
  })

  it('success case - the stacked body explains what merging it does', async () => {

    const memory = await provider()
    const result = await runStackedTouch({
      provider: memory,
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(result.pullRequest?.body).toContain('targets `contributor/feature`')
    expect(result.pullRequest?.body).toContain('tests pass')
  })

  it('success case - the contributor branch is never written to directly', async () => {
    // The whole safety argument: agent-authored commits must not appear under
    // someone else's name on a branch they are responsible for.

    const memory = new InMemoryProvider()
    await memory.createBranch('contributor/feature', 'main')
    const before = await memory.getFileContent('seed.txt', 'contributor/feature')

    await runStackedTouch({
      provider: memory,
      pullRequest: pr(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
      testCommand: ['true'],
      allowUnisolatedCommands: true,
      logger: Logger.silent(),
    })

    expect(await memory.getFileContent('seed.txt', 'contributor/feature')).toBe(before)
  })

  const defaults = {
    pullRequest: pr(),
    testCommand: ['true'],
    allowUnisolatedCommands: true,
    logger: Logger.silent(),
  }

  /** A client that remembers its first instructions and answers with `text`. */
  function answering(text: string, tasks: string[] = []): AiClient {
    return {
      ...stubClient(),
      async complete({ messages }): Promise<AiResponse> {
        tasks.push(JSON.stringify(messages))
        return { text, toolCalls: [], stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'test' }
      },
    }
  }

  it('success case - a plan is posted', async () => {
    const result = await runStackedTouch({
      ...defaults,
      provider: await provider(),
      touch: FINISHING_TOUCHES.plan,
      ai: answering('1. Split the parser.'),
      workspace: root,
    })

    expect(result.mode).toBe('none')
    expect(result.comment).toContain('1. Split the parser.')
  })

  it('success case - a suggestion shows the change itself', async () => {
    await writeFile(join(root, 'mine.txt'), 'work in progress\n')
    const ai = stubClient('end', 'simpler\n')
    const result = await runStackedTouch({
      ...defaults,
      provider: await provider(),
      touch: FINISHING_TOUCHES.simplify,
      ai: {
        ...ai,
        async complete(request): Promise<AiResponse> {
          await writeFile(join(root, 'helper.ts'), 'export const x = 1\n')
          return await ai.complete(request)
        },
      },
      workspace: root,
    })

    expect(result.mode).toBe('suggestions')
    expect(result.comment).toContain('-seed\n+simpler')
    expect(result.comment).toContain('+++ b/helper.ts\n@@ -0,0 +1,1 @@\n+export const x = 1')
    expect(result.comment).not.toContain('work in progress')
  })

  it('edge case - a change too long for a comment is cut, and says so', async () => {
    const result = await runStackedTouch({
      ...defaults,
      provider: await provider(),
      touch: FINISHING_TOUCHES.simplify,
      ai: stubClient('end', 'a line of code\n'.repeat(10_000)),
      workspace: root,
    })

    expect(result.comment.length).toBeLessThan(65_536)
    expect(result.comment).toContain('too long for a comment')
  })

  it('success case - autofix is given what the review found', async () => {
    const memory = await provider()
    const finding = { path: 'seed.txt', severity: 'major', category: 'bug', anchor: 'x', status: 'open' } as const
    memory.listOwnComments = async () => [
      `Use a Set here, because the list can hold thousands.\n\n${findingMarker('f1')}`,
      `Review\n\n${serializeReviewState({
        ...emptyReviewState(),
        reviewedSha: 'abc',
        findings: [
          { ...finding, id: 'f1', message: 'Use a Set here' },
          { ...finding, id: 'f2', message: 'Handles no empty input' },
          { ...finding, id: 'f3', message: 'Already dealt with', status: 'resolved' },
        ],
      })}`,
    ]
    const tasks: string[] = []

    await runStackedTouch({ ...defaults, provider: memory, touch: FINISHING_TOUCHES.autofix, ai: answering('done', tasks), workspace: root })

    expect(tasks[0]).toContain('because the list can hold thousands')
    expect(tasks[0]).toContain('Handles no empty input')
    expect(tasks[0]).not.toContain('Already dealt with')
  })

  it('failure case - autofix does not run when the review found nothing', async () => {
    const tasks: string[] = []
    const result = await runStackedTouch({ ...defaults, provider: await provider(), touch: FINISHING_TOUCHES.autofix, ai: answering('done', tasks), workspace: root })

    expect(result.comment).toContain('no open findings')
    expect(tasks).toEqual([])
  })

  it('success case - asking again updates the pull request', async () => {
    const memory = await provider()
    const touch = async (edit: string) => await runStackedTouch({
      ...defaults,
      provider: memory,
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', edit),
      workspace: root,
      hasNext: true,
    })

    const first = await touch('first\n')
    const second = await touch('second\n')

    expect(second.pullRequest?.number).toBe(first.pullRequest!.number)
    expect(second.comment).toContain('updated')
    expect(await memory.getFileContent('seed.txt', 'contributor/feature-buddy-docstrings')).toBe('second\n')
    expect(await memory.getPullRequests('open')).toHaveLength(1)
  })

  it('success case - the next touch does not see what this one did', async () => {
    await writeFile(join(root, 'mine.txt'), 'work in progress\n')
    await runStackedTouch({
      ...defaults,
      provider: await provider(),
      touch: FINISHING_TOUCHES.docstrings,
      ai: {
        ...stubClient(),
        async complete(request): Promise<AiResponse> {
          await writeFile(join(root, 'new [a].ts'), 'export {}\n')
          await writeFile(join(root, 'seed.txt'), 'edited\n')
          await run(['git', 'commit', '-qam', 'by the agent'], root)
          return await stubClient().complete(request)
        },
      },
      workspace: root,
      hasNext: true,
    })

    // Only what was already different is left, and nothing is lost.
    expect(await detectChangedFiles(root)).toEqual(['mine.txt'])
    expect(await Bun.file(join(root, 'seed.txt')).text()).toBe('seed\n')
    const stash = Bun.spawnSync(['git', 'stash', 'list'], { cwd: root }).stdout.toString()
    expect(stash).toContain('buddy docstrings on #42')
  })

  it('failure case - a fork gets the change as a comment', async () => {
    const memory = await provider()
    const result = await runStackedTouch({
      ...defaults,
      pullRequest: pr({ isFromFork: true, head: 'main' }),
      provider: memory,
      touch: FINISHING_TOUCHES.docstrings,
      ai: stubClient('end', 'edited\n'),
      workspace: root,
    })

    expect(result.mode).toBe('suggestions')
    expect(result.comment).toContain('fork')
    expect(await memory.branchExists('main-buddy-docstrings')).toBe(false)
  })
})
