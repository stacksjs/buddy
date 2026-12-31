import { afterEach, describe, expect, it } from 'bun:test'
import { GitLabProvider } from '../src/git/gitlab-provider'
import { Logger } from '../src/utils/logger'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

/** A merge request queued by `mergeUser`, or not at all. */
function queuedBy(mergeUser: number | null): string[] {
  const calls: string[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    calls.push(`${init?.method ?? 'GET'} ${path.split('/').at(-1)}`)
    return Response.json(path.endsWith('/user')
      ? { id: 7 }
      : { merge_when_pipeline_succeeds: mergeUser !== null, merge_user: mergeUser === null ? null : { id: mergeUser } })
  }) as unknown as typeof fetch
  return calls
}

const gitlab = (): GitLabProvider => new GitLabProvider('fixture-token', 'acme', 'app', undefined, Logger.silent())

describe('GitLab cancelAutoMerge', () => {
  it('success case - takes back what Buddy queued', async () => {
    const calls = queuedBy(7)

    expect(await gitlab().cancelAutoMerge(5)).toBe(true)
    expect(calls).toContain('POST cancel_merge_when_pipeline_succeeds')
  })

  it('failure case - leaves a merge a person queued', async () => {
    const calls = queuedBy(8)

    expect(await gitlab().cancelAutoMerge(5)).toBe(false)
    expect(calls.some(call => call.startsWith('POST'))).toBe(false)
  })

  it('edge case - asks for nothing more when none is queued', async () => {
    const calls = queuedBy(null)

    expect(await gitlab().cancelAutoMerge(5)).toBe(false)
    expect(calls).toEqual(['GET 5'])
  })
})
