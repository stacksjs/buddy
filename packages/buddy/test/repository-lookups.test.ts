import type { AgentTool } from '../src/agent/types'
import type { AiClient, AiCompletionRequest, AiResponse } from '../src/ai/types'
import type { GitFixture } from './fixtures/git-repo'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { planMode } from '../src/agent/modes'
import { Toolbelt } from '../src/agent/toolbelt'
import { createLookupTools, takeLines } from '../src/agent/tools/lookup'
import { AiProviderError } from '../src/ai/types'
import { reviewDiff } from '../src/review/engine'
import { Logger } from '../src/utils/logger'
import { openCommit, openRepository } from '../src/utils/repository-view'
import { createGitFixture } from './fixtures/git-repo'

const FILES = {
  'src/api.ts': 'export function load(id: string) {\n  return id\n}\n',
  'src/app.ts': 'import { load } from \'./api\'\nload(\'1\')\n',
  'app/[id]/page.ts': 'load(\'2\')\n',
  '.gitignore': '.env\n',
}

let fixture: GitFixture
beforeEach(() => {
  fixture = createGitFixture(FILES)
})
afterEach(() => fixture.dispose())

const paths = (found: { matches: Array<{ path: string, line: number }> }): string[] => found.matches.map(({ path, line }) => `${path}:${line}`)

describe('openRepository', () => {
  it('success case - searches and reads a commit, whatever is checked out', async () => {
    const commit = fixture.git(fixture.checkout, 'rev-parse', 'HEAD')
    writeFileSync(join(fixture.checkout, 'src/app.ts'), 'nothing\n')
    const view = openRepository(fixture.checkout, { commit })

    expect(paths(await view.search({ pattern: 'load(' }))).toEqual(['app/[id]/page.ts:1', 'src/api.ts:1', 'src/app.ts:2'])
    expect(paths(await view.search({ pattern: 'load(', path: 'app/[id]' }))).toEqual(['app/[id]/page.ts:1'])
    expect(paths(await view.search({ pattern: '^load', isRegex: true, path: 'src/*.ts' }))).toEqual(['src/app.ts:2'])
    expect(await view.read('src/app.ts')).toBe(FILES['src/app.ts'])
    expect(await view.read('src/gone.ts')).toBeNull()
    expect(await view.list('')).toEqual(['.gitignore', 'app/', 'src/'])
    expect(await view.list('src/')).toEqual(['api.ts', 'app.ts'])
  })

  it('success case - tells what is staged from what is on disk', async () => {
    writeFileSync(join(fixture.checkout, 'src/app.ts'), 'staged()\n')
    fixture.git(fixture.checkout, 'add', 'src/app.ts')
    writeFileSync(join(fixture.checkout, 'src/app.ts'), 'edited()\n')
    writeFileSync(join(fixture.checkout, 'src/new.ts'), 'edited()\n')

    const index = openRepository(fixture.checkout, 'index')
    expect(await index.read('src/app.ts')).toBe('staged()\n')
    expect(paths(await index.search({ pattern: 'edited(' }))).toEqual([])
    expect(await index.list('src')).toEqual(['api.ts', 'app.ts'])

    const disk = openRepository(fixture.checkout, 'working-tree')
    expect(await disk.read('src/app.ts')).toBe('edited()\n')
    expect(paths(await disk.search({ pattern: 'edited(' }))).toEqual(['src/app.ts:1', 'src/new.ts:1'])
    expect(await disk.list('.')).toEqual(['.gitignore', 'app/', 'src/'])
  })

  it('failure case - ignored files, git\'s own and everything outside stay out of sight', async () => {
    writeFileSync(join(fixture.checkout, '.env'), 'KEY=hidden\n')
    symlinkSync('/etc/hosts', join(fixture.checkout, 'hosts'))
    mkdirSync(join(fixture.checkout, 'linked'))
    const disk = openRepository(fixture.checkout, 'working-tree')

    expect(await disk.read('.env')).toBeNull()
    expect(await disk.read('hosts')).toBeNull()
    expect(paths(await disk.search({ pattern: 'KEY=' }))).toEqual([])
    expect(await disk.list('')).not.toContain('.env')
    await expect(disk.read('../teammate/src/app.ts')).rejects.toThrow('unsafe')
    await expect(disk.read('.git/config')).rejects.toThrow('unsafe')
    await expect(disk.search({ pattern: 'x', path: '../teammate' })).rejects.toThrow('unsafe')
  })

  it('edge case - a pattern is never read as an option, and a broken one is reported', async () => {
    const view = openRepository(fixture.checkout, 'index')
    expect(paths(await view.search({ pattern: '--open-files-in-pager=touch x' }))).toEqual([])
    // How the rest of it is worded depends on the system's regular expressions.
    await expect(view.search({ pattern: '(', isRegex: true })).rejects.toThrow('-e option, \'(\'')
    await expect(view.list('nowhere')).rejects.toThrow('No such directory')
  })

  it('edge case - says when there was more to find', async () => {
    writeFileSync(join(fixture.checkout, 'many.txt'), 'needle\n'.repeat(500))
    const view = openRepository(fixture.checkout, 'working-tree')
    const found = await view.search({ pattern: 'needle' })
    expect(found.matches.length).toBe(20)
    expect(found.isCut).toBe(true)
    expect((await view.search({ pattern: 'load(' })).isCut).toBe(false)
  })
})

describe('more than fits', () => {
  it('edge case - a search that prints too much returns what came first', async () => {
    writeFileSync(join(fixture.checkout, 'huge.txt'), `needle ${'x'.repeat(200)}\n`.repeat(40_000))
    const { matches, isCut } = await openRepository(fixture.checkout, 'working-tree').search({ pattern: 'needle' })

    expect(isCut).toBe(true)
    expect(matches[0]).toMatchObject({ path: 'huge.txt', line: 1 })
  })

  it('failure case - says so about a file it cannot return whole', async () => {
    writeFileSync(join(fixture.checkout, 'huge.txt'), 'x'.repeat(5_000_000))
    fixture.git(fixture.checkout, 'add', 'huge.txt')

    for (const source of ['index', 'working-tree'] as const)
      await expect(openRepository(fixture.checkout, source).read('huge.txt')).rejects.toThrow('Too large to read: huge.txt')
  })
})

describe('openCommit', () => {
  it('success case - fetches a commit nobody has checked out, changing nothing else', async () => {
    fixture.pushAsTeammate({ 'src/late.ts': 'late()\n' })
    const commit = fixture.git(fixture.remote, 'rev-parse', 'main')
    const before = fixture.git(fixture.checkout, 'for-each-ref')

    const view = await openCommit(join(fixture.checkout, 'src'), commit)

    expect(await view!.read('src/late.ts')).toBe('late()\n')
    expect(fixture.git(fixture.checkout, 'for-each-ref')).toBe(before)
    expect(fixture.git(fixture.checkout, 'rev-parse', '--is-shallow-repository')).toBe('false')
    expect(fixture.git(fixture.checkout, 'status', '--porcelain')).toBe('')
  })

  it('failure case - does without one that cannot be had', async () => {
    expect(await openCommit(fixture.checkout, 'a'.repeat(40))).toBeNull()
    expect(await openCommit(fixture.checkout, 'main')).toBeNull()
  })
})

describe('takeLines', () => {
  const text = 'a\nb\nc\nd\n'

  it('success case - returns a file as it is, or the lines asked for', () => {
    expect(takeLines(text, {}, { maxChars: 100 })).toEqual({ content: text })
    expect(takeLines(text, { startLine: 2, endLine: 3 }, { maxChars: 100 }).content).toBe('b\nc\n\n[lines 2-3 of 4]')
    expect(takeLines(text, {}, { maxChars: 100, isNumbered: true }).content).toBe('1\ta\n2\tb\n3\tc\n4\td')
  })

  it('edge case - says where to go on, even inside one endless line', () => {
    expect(takeLines(text, {}, { maxChars: 100, maxLines: 2 }).content).toEndWith('[lines 1-2 of 4; go on with startLine 3]')
    expect(takeLines(`${'x'.repeat(50)}\nb\n`, {}, { maxChars: 10 }).content).toBe(`${'x'.repeat(10)} [cut: the line has 50 characters]\n\n[lines 1-1 of 2; go on with startLine 2]`)
  })

  it('failure case - refuses lines that are not there', () => {
    expect(takeLines(text, { startLine: 9 }, { maxChars: 100 })).toEqual({ content: 'There is no line 9: the file has 4', isError: true })
    expect(takeLines(text, { startLine: 3, endLine: 2 }, { maxChars: 100 }).isError).toBe(true)
  })
})

describe('looking things up while planning', () => {
  const context = () => ({ workspace: fixture.checkout, baseBranch: 'main', log: () => {} })

  it('success case - finds what uses a function, and reads part of a file', async () => {
    const belt = new Toolbelt(planMode)
    expect(belt.names()).toEqual(['read_file', 'list_dir', 'search_files'])
    expect((await belt.invoke('search_files', { pattern: 'load(' }, context())).content).toContain('src/app.ts:2: load(\'1\')')
    expect((await belt.invoke('read_file', { path: 'src/api.ts', startLine: 2, endLine: 2 }, context())).content).toBe('  return id\n\n[lines 2-2 of 3]')
  })

  it('failure case - tells the model what went wrong', async () => {
    const belt = new Toolbelt(planMode)
    expect(await belt.invoke('search_files', {}, context())).toMatchObject({ isError: true })
    expect(await belt.invoke('search_files', { pattern: 'nowhere to be found' }, context())).toEqual({ content: 'No matches.' })
    expect(await belt.invoke('search_files', { pattern: '(', isRegex: true }, context())).toMatchObject({ isError: true })
  })
})

describe('looking things up while reviewing', () => {
  const DIFF = `diff --git a/src/api.ts b/src/api.ts
--- a/src/api.ts
+++ b/src/api.ts
@@ -1,3 +1,3 @@
-export function load(id: string) {
+export function load(id: number) {
   return id
 }
`
  const ANSWER = { summary: 's', effort: 1, walkthrough: [], findings: [{ path: 'src/api.ts', line: 1, severity: 'major', category: 'correctness', message: 'src/app.ts passes a string.' }] }
  const usage = { inputTokens: 1, outputTokens: 1 }
  const calls = (...toolCalls: Array<[string, Record<string, unknown>]>): Partial<AiResponse> =>
    ({ stopReason: 'tool_use', toolCalls: toolCalls.map(([name, input], index) => ({ id: String(index), name, input })) })
  const answer: Partial<AiResponse> = { stopReason: 'end', json: ANSWER }

  async function review(answers: Array<Partial<AiResponse> | Error>, options: { maxLookups?: number, acceptsTools?: boolean } = {}) {
    const requests: AiCompletionRequest[] = []
    const ai = {
      acceptsTools: options.acceptsTools,
      complete: async (request: AiCompletionRequest) => {
        requests.push(request)
        const next = answers[Math.min(requests.length, answers.length) - 1]!
        if (next instanceof Error)
          throw next
        return { text: '', toolCalls: [], usage, model: 'm', ...next }
      },
    } as unknown as AiClient
    const repository = openRepository(fixture.checkout, 'index')
    const result = await reviewDiff(ai, { diff: DIFF, repository, maxLookups: options.maxLookups, logger: Logger.silent() })
    return { requests, result }
  }

  it('success case - gives the model what it asks for, marked as data', async () => {
    const { requests, result } = await review([calls(['search_files', { pattern: 'load(' }], ['read_file', { path: 'src/app.ts' }]), answer])

    expect(requests).toHaveLength(2)
    expect(requests[0]!.tools!.map(tool => tool.name)).toEqual(['search_files', 'read_file', 'list_dir'])
    expect(requests[0]!.system).toContain('You have 10 lookups')
    const told = requests[1]!.messages.at(-1)!
    expect(told.role).toBe('user')
    expect(told.content).toContain('src/app.ts:2: load(\'1\')')
    expect(told.content).toContain('2\tload(\'1\')')
    expect(told.content).toContain('<untrusted-content')
    expect(result.findings).toMatchObject([{ path: 'src/api.ts', line: 1 }])
  })

  it('edge case - an answer that needs no lookup takes one request', async () => {
    expect((await review([answer])).requests).toHaveLength(1)
  })

  it('failure case - a model that keeps asking has to answer in the end', async () => {
    const more = calls(['list_dir', {}])
    const { requests, result } = await review([more, more, more, answer], { maxLookups: 2 })

    expect(requests.map(request => Boolean(request.tools))).toEqual([true, true, true, false])
    expect(requests[3]!.messages.at(-1)!.content).toContain('no lookups left')
    expect(result.findings).toHaveLength(1)
  })

  it('failure case - reviews the diff alone where a model takes no tools', async () => {
    const refused = new AiProviderError('tools are not supported', 'openai-compatible', 400)
    const { requests, result } = await review([refused, answer])

    expect(requests.map(request => Boolean(request.tools))).toEqual([true, false])
    expect(requests[1]!.system).not.toContain('lookups')
    expect(result.findings).toHaveLength(1)
    await expect(review([new AiProviderError('overloaded', 'anthropic', 529), answer])).rejects.toThrow('overloaded')
  })

  it('edge case - offers nothing when switched off, or to a client without tools', async () => {
    for (const options of [{ maxLookups: 0 }, { acceptsTools: false }]) {
      const { requests } = await review([answer], options)
      expect(requests[0]!.tools).toBeUndefined()
      expect(requests[0]!.system).not.toContain('lookups')
    }
  })

  it('failure case - hides credentials it comes across', async () => {
    const key = ['AKIA', 'Q7RTZ2MXV9KBW4HD'].join('')
    writeFileSync(join(fixture.checkout, 'src/keys.ts'), `const key = '${key}'\n`)
    const tools = createLookupTools(openRepository(fixture.checkout, 'working-tree'))
    const read = tools.find((tool: AgentTool) => tool.name === 'read_file')!
    const output = await read.run({ path: 'src/keys.ts' }, { workspace: '', baseBranch: '', log: () => {} })
    expect(output.content).toContain('const key')
    expect(output.content).not.toContain(key)
  })
})
