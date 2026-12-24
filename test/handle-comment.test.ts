import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { findingMarker } from '../src/review/marker'

const CLI = resolve(import.meta.dir, '../bin/cli.ts')
const BOT = 'github-actions[bot]'
const FINDING = `The id is never checked.\n${findingMarker('abc')}`

/**
 * The whole way from a comment to what it does, against a stand-in for GitHub.
 */
describe('buddy handle-comment', () => {
  let project: string
  let server: ReturnType<typeof Bun.serve>
  let replies: string[]
  let resolved: string[]
  let permission: string

  beforeEach(() => {
    replies = []
    resolved = []
    permission = 'write'
    project = mkdtempSync(join(tmpdir(), 'buddy-comment-'))
    server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        const body = request.method === 'POST' ? await request.json() as { body?: string, query?: string, variables?: Record<string, string> } : {}
        if (path.endsWith('/permission'))
          return Response.json({ permission })
        if (path.endsWith('/pulls/7/comments/9/replies')) {
          replies.push(body.body ?? '')
          return Response.json({ id: 11 })
        }
        if (path.endsWith('/pulls/7/comments'))
          return Response.json([{ id: 9, user: { login: BOT }, body: FINDING }])
        if (path.endsWith('/graphql') && body.query?.includes('resolveReviewThread')) {
          resolved.push(JSON.stringify(body.variables))
          return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } })
        }
        if (path.endsWith('/graphql')) {
          const thread = { id: 'thread-1', isResolved: false, path: 'src/a.ts', line: 3, comments: { nodes: [{ body: FINDING, author: { login: BOT } }] } }
          return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes: [thread], pageInfo: { hasNextPage: false } } } } } })
        }
        return Response.json([])
      },
    })
    writeFileSync(join(project, 'buddy.config.json'), JSON.stringify({
      repository: { provider: 'github', owner: 'o', name: 'r', baseBranch: 'main', apiUrl: `http://localhost:${server.port}` },
    }))
  })

  afterEach(() => {
    server.stop(true)
    rmSync(project, { recursive: true, force: true })
  })

  async function comment(body: string, overrides: Record<string, unknown> = {}): Promise<{ code: number, output: string }> {
    const payload = join(project, 'event.json')
    writeFileSync(payload, JSON.stringify({
      pull_request: { number: 7 },
      comment: { id: 10, in_reply_to_id: 9, path: 'src/a.ts', body, user: { login: 'maintainer', type: 'User' }, ...overrides },
    }))
    const child = Bun.spawn([process.execPath, CLI, 'handle-comment', '--payload', payload, '--verbose'], {
      cwd: project,
      env: { PATH: process.env.PATH, HOME: project, GITHUB_TOKEN: 'test' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    return { code, output: out + err }
  }

  it('success case - dismissing a finding closes its thread and answers in it', async () => {
    const { code, output } = await comment('@buddy dismiss')

    expect({ code, output, replies: replies.length }).toMatchObject({ code: 0, replies: 1 })
    expect(replies[0]).toContain('Dismissed. Tell me why')
    expect(resolved).toHaveLength(1)
    expect(resolved[0]).toContain('thread-1')
  })

  it('failure case - somebody without write access dismisses nothing', async () => {
    permission = 'read'
    await comment('@buddy dismiss because I say so')

    expect(resolved).toEqual([])
    expect(replies.join()).not.toContain('Dismissed')
  })

  it('edge case - a comment that quotes the command does nothing', async () => {
    const { code } = await comment('Use `@buddy dismiss` for that.')

    expect(code).toBe(0)
    expect([...replies, ...resolved]).toEqual([])
  })
})
