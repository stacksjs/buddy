import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { evaluatePullRequestWatch, PullRequestWatchStore, WATCH_WAKE_LIMIT, type WatchedPullRequest, watchPullRequests } from '../src/pull-request-watch'

const head = 'a'.repeat(40)
const pushed = 'b'.repeat(40)
const pull = { repository: 'acme/api', number: 7, repositoryKey: '' }
const open = (change: Partial<WatchedPullRequest> = {}): WatchedPullRequest =>
  ({ state: 'OPEN', head, base: 'main', conflicting: false, checks: [], truncated: false, remarks: [], ...change })
const checks = (...states: string[]) => states.map((status, index) => ({ name: `check ${index + 1}`, status }))
const remark = (id: string, at: string, body = 'Please rename this') =>
  ({ id, at, body, author: 'sam', verdict: '', path: '', url: `https://github.com/acme/api/pull/7#${id}` })

/** Feed reads in order and collect the messages they produce. */
function replay(reads: WatchedPullRequest[]) {
  const store = new PullRequestWatchStore(new Database(':memory:'))
  store.start(1, pull, Date.UTC(2026, 0, 1))
  return reads.map((read) => {
    const watch = store.list()[0]!
    const result = evaluatePullRequestWatch(watch, read)
    store.save(watch, result.next)
    return result
  })
}
const messages = (...reads: WatchedPullRequest[]) => replay(reads).map(result => result.message)

describe('what counts as news on a pull request', () => {
  test('starts quietly, then reports a failure once per push', () => {
    const [baseline, same, more, push] = messages(open({ checks: checks('failed', 'pending') }), open({ checks: checks('failed', 'pending') }),
      open({ checks: checks('failed', 'cancelled') }), open({ head: pushed, checks: checks('failed') }))
    expect([baseline, same]).toEqual([undefined, undefined])
    expect(more).toContain('- Checks failed on aaaaaaa:\n  - check 2')
    expect(more).not.toContain('check 1')
    expect(push).toContain('- Checks failed on bbbbbbb:\n  - check 1')
  })

  test('reports a pass once, and only when every check has finished', () => {
    expect(messages(open({ checks: checks('passed') }), open({ checks: checks('passed') }))).toEqual([undefined, undefined])
    const [, , passed, again, rerun, repeated, fixed] = messages(open(), open({ checks: checks('passed', 'pending') }), open({ checks: checks('passed', 'skipped') }),
      open({ checks: checks('passed', 'skipped') }), open({ checks: checks('pending', 'skipped') }), open({ checks: checks('passed', 'skipped') }),
      open({ head: pushed, checks: checks('passed') }))
    expect(passed).toContain('- All 2 checks passed on aaaaaaa.')
    expect([again, rerun, repeated]).toEqual([undefined, undefined, undefined])
    expect(fixed).toContain('- The check passed on bbbbbbb.')
    expect(messages(open(), open({ checks: checks('passed'), truncated: true }))[1]).toBeUndefined()
  })

  test('quotes each new comment once, including two in the same second', () => {
    const at = '2026-01-02T00:00:00Z'
    const [first, second, none] = messages(open({ remarks: [remark('old', '2025-01-01T00:00:00Z'), remark('one', at, 'Line\none <!-- hidden -->')] }),
      open({ remarks: [remark('one', at), remark('two', at)] }), open({ remarks: [remark('one', at), remark('two', at)] }))
    expect(first).toContain('- 1 new comment, quoted from GitHub:\n  - sam: "Line one" https://github.com/acme/api/pull/7#one')
    expect(second).toContain('#two')
    expect(second).not.toContain('#one')
    expect(none).toBeUndefined()
  })

  test('reports a conflict once and waits while GitHub is still working it out', () => {
    const [, conflict, unknown, still] = messages(open(), open({ conflicting: true }), open({ conflicting: null }), open({ conflicting: true }))
    expect(conflict).toContain('- The branch conflicts with main.')
    expect([unknown, still]).toEqual([undefined, undefined])
  })

  test('ends on a merge, a close, or a run of nothing but comments', () => {
    expect(replay([open({ state: 'MERGED' })])[0]).toMatchObject({ ended: true, message: expect.stringContaining('was merged into main') })
    expect(replay([open({ state: 'CLOSED' })])[0]!.message).toContain('was closed without merging')
    const chatter = Array.from({ length: WATCH_WAKE_LIMIT }, (_, index) => open({ remarks: [remark(String(index), `2026-01-02T00:00:${10 + index}Z`)] }))
    const results = replay(chatter)
    expect(results.map(result => result.ended)).toEqual([...Array(WATCH_WAKE_LIMIT - 1).fill(false), true])
    expect(results.at(-1)!.message).toContain('stopped watching after 10 comment-only updates')
    expect(replay([...chatter.slice(0, 5), open({ head: pushed }), ...chatter.slice(5).map(read => ({ ...read, head: pushed }))]).at(-1)!.ended).toBe(false)
  })
})

describe('the watcher', () => {
  function fixture(reads: (WatchedPullRequest | Error)[], target: 'ready' | 'waiting' | 'gone' = 'ready') {
    const store = new PullRequestWatchStore(new Database(':memory:'))
    const sent: string[] = []
    const control = { refuse: false, target, reads: 0 }
    const watcher = watchPullRequests({
      store, interval: 60_000,
      target: () => control.target === 'ready' ? { path: '/', pull } : control.target === 'waiting' ? null : undefined,
      read: async () => {
        control.reads++
        const next = reads.length > 1 ? reads.shift()! : reads[0]!
        if (next instanceof Error) throw next
        return next
      },
      deliver: async (_, message) => {
        if (control.refuse) throw new Error('busy')
        sent.push(message)
      },
    })
    return { store, sent, control, watcher }
  }

  test('reads at once, sends news, and forgets an ended pull request', async () => {
    const { store, sent, watcher } = fixture([open(), open({ checks: checks('failed') }), open({ state: 'MERGED' })])
    await watcher.start(1, pull)
    for (let pass = 0; pass < 3; pass++) await watcher.check()
    await watcher.check()
    expect(sent.map(message => message.split('\n')[1] ?? message)).toEqual(['- Checks failed on aaaaaaa:', expect.stringContaining('was merged')])
    expect(store.list()).toEqual([])
    watcher.close()
  })

  test('sends refused news again and leaves a waiting thread alone', async () => {
    const { store, sent, control, watcher } = fixture([open(), open({ checks: checks('failed') })])
    await watcher.start(1, pull)
    await watcher.check()
    control.refuse = true
    await watcher.check()
    control.refuse = false
    expect(sent).toEqual([])
    for (let pass = 0; pass < 3; pass++) await watcher.check()
    expect(sent).toHaveLength(1)
    control.target = 'waiting'
    const { reads } = control
    await watcher.check()
    expect(control.reads).toBe(reads)
    expect(store.has(1, { repository: 'ACME/api', number: 7 })).toBe(true)
    control.target = 'gone'
    await watcher.check()
    expect(store.list()).toEqual([])
    watcher.close()
  })

  test('backs off from a pull request it cannot read', async () => {
    const { control, watcher } = fixture([new Error('offline')])
    await watcher.start(1, pull)
    for (let pass = 0; pass < 12; pass++) await watcher.check()
    expect(control.reads).toBeLessThan(6)
    watcher.close()
  })
})
