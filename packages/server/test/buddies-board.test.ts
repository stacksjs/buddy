import type { Driver, ProviderInstance } from '@buddy/drivers'
import type { HarnessState, ProfileState, SessionState, TurnState } from '@buddy/engine'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { derivedId, emptyState } from '@buddy/engine'
import {
  BuddiesBoardStore,
  checkCommitIdentities,
  deriveNativeBuddyCard,
  EXPECTED_GIT_EMAIL,
  EXPECTED_GIT_NAME,
  resolveExpectedGitIdentity,
  fetchBuddyGitHubCommitsToday,
  inspectBuddyGitWorkspace,
  localDateKey,
  localDayBoundsIso,
  nativeBuddyId,
  parseBuddyGitHubCommitsResponse,
} from '../src/buddies-board'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

function makeTurn(overrides: Partial<TurnState> = {}): TurnState {
  return {
    id: 1,
    role: 'user',
    status: 'complete',
    prompt: 'Implement Buddies Board',
    response: 'Done implementing the store and UI.',
    toolCalls: [],
    tokensIn: 10,
    tokensOut: 20,
    cost: 0,
    ...overrides,
  }
}

function makeSession(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 10,
    workspaceId: 100,
    driverKind: 'claude',
    model: 'claude-sonnet-4-6',
    providerSessionId: 'ps-1',
    state: 'idle',
    lastSeq: 5,
    lastActivityAt: 1_700_000_000_000,
    turns: [makeTurn()],
    checkpoints: [],
    followUps: { entries: [], held: false },
    pendingApprovals: [],
    pendingInputs: [],
    isolate: false,
    worktreePath: '',
    branch: 'feat/buddies-board-overseer',
    ...overrides,
  }
}

function makeProfile(overrides: Partial<ProfileState> = {}): ProfileState {
  return {
    id: 1,
    name: 'Personal',
    icon: '',
    tint: '',
    position: 0,
    workspaceIds: [100],
    mcpServers: [],
    ...overrides,
  }
}

function makeState(): HarnessState {
  const state = emptyState()
  state.profiles.set(1, makeProfile())
  state.workspaces.set(100, { id: 100, profileId: 1, path: '/tmp/projects/harness', trusted: true })
  return state
}

describe('Buddies Board native thread lane mapping and git identity guard', () => {
  it('maps native Buddy threads cleanly across Urgent, Active, CLI Mode, and Done lanes', () => {
    const state = makeState()
    const now = 1_700_000_100_000

    // 1. Urgent: awaiting tool approval
    const approvalSession = makeSession({
      id: 1,
      state: 'awaiting-approval',
      pendingApprovals: [{ approvalId: 1, toolName: 'Bash', detail: 'rm -rf dist' }],
      turns: [makeTurn({ status: 'running', prompt: 'Clean build output' })],
    })
    const approvalCard = deriveNativeBuddyCard(state, approvalSession, { now, suggestion: null })
    expect(approvalCard?.lane).toBe('urgent')
    expect(approvalCard?.mode).toBe('question')
    expect(approvalCard?.blocking).toContain('Bash')
    expect(approvalCard?.source).toBe('native')
    expect(approvalCard?.threadHref).toBe('/s/1#turn-1')

    // 2. Urgent: awaiting question answer
    const inputSession = makeSession({
      id: 2,
      state: 'awaiting-input',
      pendingInputs: [{
        requestId: 'req-1',
        turnId: 1,
        outcome: 'pending',
        questions: [{ id: 'q1', question: 'Should we keep SQLite WAL mode?', kind: 'choice', options: [] }],
      }],
      turns: [makeTurn({ status: 'running' })],
    })
    const inputCard = deriveNativeBuddyCard(state, inputSession, { now, suggestion: null })
    expect(inputCard?.lane).toBe('urgent')
    expect(inputCard?.blocking).toContain('SQLite WAL mode')

    // 3. Urgent: failed turn
    const failedSession = makeSession({
      id: 3,
      state: 'failed',
      lastError: 'Provider disconnected mid-turn',
      turns: [makeTurn({ status: 'failed' })],
    })
    const failedCard = deriveNativeBuddyCard(state, failedSession, { now, suggestion: null })
    expect(failedCard?.lane).toBe('urgent')
    expect(failedCard?.blocking).toContain('Provider disconnected')

    // 4. Active: streaming code or editing files
    const activeStreaming = makeSession({
      id: 4,
      state: 'running',
      turns: [makeTurn({ status: 'running', toolCalls: [{ callId: 'c1', name: 'Edit', detail: 'buddies.ts', ok: null }] })],
    })
    const activeCard = deriveNativeBuddyCard(state, activeStreaming, { now, suggestion: null })
    expect(activeCard?.lane).toBe('active')
    expect(activeCard?.mode).toBe('coding')
    expect(activeCard?.modeDetail).toContain('Editing buddies.ts')

    // 5. CLI Mode: running shell/build/test tool call
    const cliSession = makeSession({
      id: 5,
      state: 'running',
      turns: [makeTurn({ status: 'running', toolCalls: [{ callId: 'c2', name: 'Bash', detail: 'bun run test:packages', ok: null }] })],
    })
    const cliCard = deriveNativeBuddyCard(state, cliSession, { now, suggestion: null })
    expect(cliCard?.lane).toBe('cli')
    expect(cliCard?.mode).toBe('cli')
    expect(cliCard?.modeDetail).toContain('bun run test:packages')

    // 6. CLI Mode: running background sub-buddy
    const subBuddySession = makeSession({
      id: 6,
      state: 'running',
      turns: [makeTurn({
        status: 'running',
        subagents: [{
          taskId: 'sub-1',
          providerSessionId: 'sub-ps',
          parentCallId: 'c3',
          title: 'Run typecheck sweep',
          status: 'running',
        }],
      })],
    })
    const subBuddyCard = deriveNativeBuddyCard(state, subBuddySession, { now, suggestion: null })
    expect(subBuddyCard?.lane).toBe('cli')
    expect(subBuddyCard?.modeDetail).toContain('Run typecheck sweep')

    // 7. Done: idle thread retains suggestion
    const doneSession = makeSession({ id: 7, state: 'idle' })
    const suggestion = { summary: 'Add E2E check', prompt: 'Write a headless check for /buddies', author: 'Overseer', updatedAt: now }
    const doneCard = deriveNativeBuddyCard(state, doneSession, { now, suggestion })
    expect(doneCard?.lane).toBe('done')
    expect(doneCard?.mode).toBe('done')
    expect(doneCard?.suggestion?.summary).toBe('Add E2E check')

    // 8. Archived and snoozed threads are excluded
    const archivedSession = makeSession({ id: 8, navigation: { archivedAt: now - 1000 } })
    expect(deriveNativeBuddyCard(state, archivedSession, { now, suggestion: null })).toBeNull()
    const snoozedSession = makeSession({ id: 9, navigation: { snoozedUntil: now + 60_000 } })
    expect(deriveNativeBuddyCard(state, snoozedSession, { now, suggestion: null })).toBeNull()
  })

  it('verifies git author/committer identity and counts today commits on real git repos', () => {
    const root = mkdtempSync(join(tmpdir(), 'buddies-git-check-'))
    try {
      const repo = join(root, 'sample-repo')
      mkdirSync(repo)
      execFileSync('git', ['init', '-qb', 'main'], { cwd: repo })
      writeFileSync(join(repo, 'README.md'), 'hello\n')
      execFileSync('git', ['add', 'README.md'], { cwd: repo })
      execFileSync('git', [
        '-c', `user.name=${EXPECTED_GIT_NAME}`,
        '-c', `user.email=${EXPECTED_GIT_EMAIL}`,
        'commit', '-q', '-m', 'feat: initial commit',
      ], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: EXPECTED_GIT_NAME,
          GIT_AUTHOR_EMAIL: EXPECTED_GIT_EMAIL,
          GIT_COMMITTER_NAME: EXPECTED_GIT_NAME,
          GIT_COMMITTER_EMAIL: EXPECTED_GIT_EMAIL,
        },
      })

      const okInfo = inspectBuddyGitWorkspace(repo)
      expect(okInfo.isRepo).toBe(true)
      expect(okInfo.app).toBe('sample-repo')
      expect(okInfo.branch).toBe('main')
      expect(okInfo.commitsToday).toBe(1)
      expect(okInfo.authorOk).toBe(true)
      expect(okInfo.authorIssues).toEqual([])

      // Add a commit with a disallowed Co-Authored-By trailer and wrong author
      writeFileSync(join(repo, 'README.md'), 'hello world\n')
      execFileSync('git', ['add', 'README.md'], { cwd: repo })
      execFileSync('git', [
        '-c', 'user.name=Wrong Person',
        '-c', 'user.email=wrong@example.com',
        'commit', '-q', '-m', 'fix: test\n\nCo-Authored-By: Bot <bot@example.com>',
      ], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Wrong Person',
          GIT_AUTHOR_EMAIL: 'wrong@example.com',
          GIT_COMMITTER_NAME: 'Wrong Person',
          GIT_COMMITTER_EMAIL: 'wrong@example.com',
        },
      })

      const badInfo = inspectBuddyGitWorkspace(repo)
      expect(badInfo.authorOk).toBe(false)
      expect(badInfo.authorIssues.some(issue => issue.includes('Wrong Person'))).toBe(true)
      expect(badInfo.authorIssues.some(issue => issue.includes('Co-Authored-By'))).toBe(true)

      expect(checkCommitIdentities([{
        hash: 'abc1234',
        authorName: EXPECTED_GIT_NAME,
        authorEmail: EXPECTED_GIT_EMAIL,
        committerName: EXPECTED_GIT_NAME,
        committerEmail: EXPECTED_GIT_EMAIL,
        body: 'feat: clean commit',
      }]).ok).toBe(true)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('handles external buddy report/leave, urgent note auto-clear, suggestion auto-clear, rules CRUD, and workday progress', () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddies-store-'))
    const db = new Database(join(dir, 'buddies.sqlite'))
    try {
      const store = new BuddiesBoardStore(db, {
        inspectGit: repoDir => ({
          isRepo: false,
          app: 'harness',
          dir: repoDir,
          commitsToday: 0,
          authorOk: true,
          authorIssues: [],
        }),
      })

      // Seeded default rules exist
      const seededRules = store.listRules()
      expect(seededRules.length).toBeGreaterThanOrEqual(5)

      // Rules CRUD
      const created = store.addRule({ category: 'git', text: 'Verify origin/main before merge.' })
      expect(created.category).toBe('git')
      const updated = store.updateRule(created.id, { category: 'workflow', text: 'Always review branch diff.' })
      expect(updated?.category).toBe('workflow')
      expect(updated?.text).toBe('Always review branch diff.')
      expect(store.removeRule(created.id)).toBe(true)
      expect(store.listRules().some(r => r.id === created.id)).toBe(false)

      // External buddy reports Urgent question
      const { buddy: urgentExt } = store.reportExternal({
        id: 'ext-claude-1',
        mode: 'question',
        app: 'harness',
        dir: '~/Documents/Projects/harness',
        model: 'Claude Opus',
        origin: 'chris',
        done: 'Built schema',
        next: 'Waiting for confirm',
        blocking: 'Should we keep SSE heartbeat at 25s?',
        commitsToday: 3,
      })
      expect(urgentExt.lane).toBe('urgent')
      expect(urgentExt.blocking).toBe('Should we keep SSE heartbeat at 25s?')

      // Add linked urgent Overseer note + non-urgent info note
      const urgentNote = store.addNote({
        level: 'urgent',
        title: 'Claude Opus blocked on SSE heartbeat',
        body: 'Needs decision on heartbeat interval.',
        buddyId: urgentExt.id,
        app: 'harness',
      })
      const infoNote = store.addNote({
        level: 'info',
        title: 'Standing check',
        body: 'All checks green.',
      })
      expect(store.listNotes()).toHaveLength(2)

      // Recover external buddy -> urgent note auto-clears, info note remains
      const { buddy: resumedExt } = store.reportExternal({
        id: 'ext-claude-1',
        mode: 'coding',
        detail: 'buddies-http.ts',
        app: 'harness',
        dir: '~/Documents/Projects/harness',
        model: 'Claude Opus',
        done: 'Confirmed 25s heartbeat',
        next: 'Writing routes',
      })
      expect(resumedExt.lane).toBe('active')
      const remainingNotes = store.listNotes()
      expect(remainingNotes.some(n => n.id === urgentNote.id)).toBe(false)
      expect(remainingNotes.some(n => n.id === infoNote.id)).toBe(true)

      // Guardrail: reporting done while detail says running stays in CLI Mode
      const { buddy: guardedCli } = store.reportExternal({
        id: 'ext-claude-1',
        mode: 'done',
        detail: 'Running tests',
        app: 'harness',
        dir: '~/Documents/Projects/harness',
        model: 'Claude Opus',
        done: 'Finished edits',
        next: 'Running bun test',
      })
      expect(guardedCli.lane).toBe('cli')

      // Transition cleanly to Done + attach suggestion
      store.reportExternal({
        id: 'ext-claude-1',
        mode: 'done',
        detail: 'Turn done - idle',
        app: 'harness',
        dir: '~/Documents/Projects/harness',
        model: 'Claude Opus',
        done: 'All tests pass',
        next: 'Waiting for next prompt',
        commitsToday: 4,
      })
      const attached = store.attachSuggestion(null, {
        buddyId: 'ext-claude-1',
        summary: 'Run headless Chromium smoke check',
        prompt: 'Run scripts/drive-buddies.ts in light and dark mode.',
        author: 'Overseer',
      })
      expect(attached?.suggestion.summary).toBe('Run headless Chromium smoke check')
      expect(store.buildBoardState(null).totals.suggestionsReady).toBe(1)

      // Resuming external buddy auto-clears attached suggestion
      store.reportExternal({
        id: 'ext-claude-1',
        mode: 'coding',
        detail: 'drive-buddies.ts',
        app: 'harness',
        dir: '~/Documents/Projects/harness',
        model: 'Claude Opus',
        done: 'Starting E2E check',
        next: 'Writing script',
      })
      expect(store.buildBoardState(null).totals.suggestionsReady).toBe(0)

      // Leave external buddy -> card removed but 4 commits today stay preserved in ledger
      const { removed } = store.leaveExternal({ buddyId: 'ext-claude-1' })
      expect(removed?.id).toBe('ext-claude-1')
      const afterLeave = store.buildBoardState(null)
      expect(afterLeave.buddies).toHaveLength(0)
      expect(afterLeave.totals.commitsToday).toBe(4)
      expect(afterLeave.commitsByRepo).toEqual([{ repo: 'harness', commits: 4 }])

      // Workday progress save + append + clear
      const wd1 = store.saveWorkdayProgress({
        headline: 'Buddies Board milestone',
        overview: 'Native and external buddies unified.',
        items: [{ app: 'harness', status: 'shipped', summary: 'Built Buddies Board store', detail: '4 commits' }],
      })
      expect(wd1.items).toHaveLength(1)
      const wd2 = store.saveWorkdayProgress({
        append: true,
        items: [{ app: 'harness', status: 'in-progress', summary: 'Running E2E checks' }],
      })
      expect(wd2.items).toHaveLength(2)
      expect(store.clearWorkdayProgress()).toBe(true)
      expect(store.readWorkdayProgress()).toBeNull()
    }
    finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('parses and merges GitHub commits-today snapshots into Buddies Board totals and repo breakdowns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'buddies-github-sync-'))
    const db = new Database(join(dir, 'buddies.sqlite'))
    try {
      const now = Date.now()
      const bounds = localDayBoundsIso(now)
      expect(bounds.from).toContain(`${bounds.dateKey}T00:00:00`)
      expect(bounds.to).toContain(`${bounds.dateKey}T23:59:59`)

      const parsed = parseBuddyGitHubCommitsResponse({
        data: {
          user: {
            contributionsCollection: {
              totalCommitContributions: 8,
              restrictedContributionsCount: 2,
              commitContributionsByRepository: [
                { repository: { name: 'harness', nameWithOwner: 'stacksjs/harness' }, contributions: { totalCount: 5 } },
                { repository: { name: 'stacks', nameWithOwner: 'stacksjs/stacks' }, contributions: { totalCount: 3 } },
              ],
            },
          },
        },
      }, 'glennmichael123', bounds.dateKey, now)

      expect(parsed).toMatchObject({
        login: 'glennmichael123',
        date: bounds.dateKey,
        totalCommits: 10,
        byRepo: { harness: 5, stacks: 3 },
        byRepoFullName: { harness: 'stacksjs/harness', stacks: 'stacksjs/stacks' },
      })

      const fetched = await fetchBuddyGitHubCommitsToday({
        login: 'glennmichael123',
        token: 'test-token',
        now,
        fetchImpl: async () => Response.json({
          data: {
            user: {
              contributionsCollection: {
                totalCommitContributions: 6,
                restrictedContributionsCount: 1,
                commitContributionsByRepository: [
                  { repository: { name: 'harness', nameWithOwner: 'stacksjs/harness' }, contributions: { totalCount: 6 } },
                ],
              },
            },
          },
        }),
      })
      expect(fetched?.totalCommits).toBe(7)

      // Fail-open when token is missing
      expect(await fetchBuddyGitHubCommitsToday({ token: null })).toBeNull()

      const store = new BuddiesBoardStore(db, {
        inspectGit: repoDir => ({
          isRepo: false,
          app: 'harness',
          dir: repoDir,
          commitsToday: 0,
          authorOk: true,
          authorIssues: [],
        }),
        syncGitHubCommits: async () => fetched,
      })

      store.reportExternal({
        id: 'ext-gh-1',
        mode: 'done',
        app: 'harness',
        dir: '~/Documents/Projects/harness',
        model: 'Antigravity Neon',
        commitsToday: 2,
      }, null, now)

      const synced = await store.syncGitHubCommitsToday()
      expect(synced?.totalCommits).toBe(7)

      const board = store.buildBoardState(null, { now })
      expect(board.totals.commitsSource).toBe('github')
      expect(board.totals.githubLogin).toBe('glennmichael123')
      expect(board.totals.commitsToday).toBe(7)
      expect(board.commitsByRepo).toEqual([
        { repo: 'harness', fullName: 'stacksjs/harness', commits: 6 },
      ])
      expect(board.buddies[0]?.commitsToday).toBe(6)
    }
    finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Buddies Board HTTP server, SSE stream, and 1-click native suggestion dispatch', () => {
  let dir: string
  let dbPath: string
  let workspaceDir: string
  let dispatchedPrompts: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'buddies-server-'))
    dbPath = join(dir, 'state.sqlite')
    workspaceDir = join(dir, 'buddy-workspace')
    mkdirSync(workspaceDir)
    prepareDatabase(dbPath)
    dispatchedPrompts = []
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeDriver(): Driver {
    const instance: ProviderInstance = {
      async *startTurn(input) {
        dispatchedPrompts.push(input.text)
        yield { type: 'session-bound', providerSessionId: 'ps-buddies-test' }
        yield { type: 'assistant-delta', text: `Executed: ${input.text}` }
        yield { type: 'turn-complete', tokensIn: 12, tokensOut: 18, costMicros: 0 }
      },
      async interrupt() {},
      async respondApproval() {},
      async stop() {},
    }
    return {
      kind: 'claude',
      async probe() { return { status: 'ready' } },
      async create() { return instance },
    }
  }

  it('serves /buddies SSR, /api/buddies/* CRUD, SSE live updates, and dispatches suggestions into native Buddy threads', async () => {
    const host = await serve({
      port: 0,
      databasePath: dbPath,
      resolveDriver: () => fakeDriver(),
      buddies: {
        githubPollIntervalMs: 0,
        inspectGit: repoDir => ({
          isRepo: true,
          app: 'buddy-workspace',
          dir: repoDir,
          branch: 'feat/buddies-board-overseer',
          commitsToday: 2,
          authorOk: true,
          authorIssues: [],
        }),
        syncGitHubCommits: async () => ({
          login: 'glennmichael123',
          date: localDateKey(),
          totalCommits: 9,
          byRepo: { 'buddy-workspace': 6, 'stacks': 3 },
          byRepoFullName: { 'buddy-workspace': 'stacksjs/harness', 'stacks': 'stacksjs/stacks' },
          fetchedAt: Date.now(),
        }),
      },
    })
    try {
      const base = `http://127.0.0.1:${host.server.port}`
      const at = Date.now()
      await host.engine.dispatch({ id: 'p1', at, command: { type: 'profile.create', name: 'Work' } })
      const profileId = derivedId('p1')
      await host.engine.dispatch({ id: 'w1', at, command: { type: 'workspace.register', profileId, path: workspaceDir, trusted: true } })
      const workspaceId = derivedId('w1')
      await host.engine.dispatch({ id: 's1', at, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
      const sessionId = derivedId('s1')
      const nativeId = nativeBuddyId(sessionId)

      // 1. Native Buddy thread automatically appears on GET /api/buddies/board in Done lane
      const initialBoardRes = await fetch(`${base}/api/buddies/board`)
      expect(initialBoardRes.status).toBe(200)
      const initialBoard = await initialBoardRes.json() as {
        buddies: Array<{ id: string, lane: string, source: string, commitsToday: number, authorOk: boolean }>
        totals: { nativeCount: number, done: number, commitsToday: number }
      }
      expect(initialBoard.totals.nativeCount).toBe(1)
      expect(initialBoard.totals.done).toBe(1)
      expect(initialBoard.totals.commitsToday).toBe(2)
      expect(initialBoard.buddies[0]).toMatchObject({
        id: nativeId,
        lane: 'done',
        source: 'native',
        commitsToday: 2,
        authorOk: true,
      })

      // 2. Attach an urgent Overseer note for this native thread and verify turn dispatch auto-clears it
      const noteRes = await fetch(`${base}/api/buddies/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          level: 'urgent',
          title: 'Needs next prompt',
          body: 'Follow up with verification.',
          buddyId: nativeId,
          app: 'buddy-workspace',
        }),
      })
      expect(noteRes.status).toBe(201)

      // 3. Attach suggestion to native Buddy thread
      const suggestRes = await fetch(`${base}/api/buddies/suggestions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buddyId: nativeId,
          summary: 'Run full test sweep',
          prompt: 'Please run all package tests and summarize.',
          author: 'Overseer',
        }),
      })
      expect(suggestRes.status).toBe(201)

      // 4. Open SSE stream and confirm initial snapshot + live push on external report
      const sseController = new AbortController()
      const sseRes = await fetch(`${base}/api/buddies/stream`, { signal: sseController.signal })
      expect(sseRes.status).toBe(200)
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream')
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()

      const firstChunk = await reader.read()
      const firstText = decoder.decode(firstChunk.value)
      expect(firstText).toContain('event: state')
      expect(firstText).toContain('Run full test sweep')

      // Post external buddy report and verify SSE broadcasts live update
      const extRes = await fetch(`${base}/api/buddies/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'antigravity-1',
          mode: 'cli',
          detail: 'bun test',
          app: 'stacks',
          dir: '~/Documents/Projects/stacks',
          model: 'Antigravity Neon',
          done: 'Updated docs',
          next: 'Running tests',
          commitsToday: 1,
        }),
      })
      expect(extRes.status).toBe(200)

      const secondChunk = await reader.read()
      const secondText = decoder.decode(secondChunk.value)
      expect(secondText).toContain('antigravity-1')
      expect(secondText).toContain('Antigravity Neon')
      sseController.abort()

      // External buddy cannot use 1-click native run
      const badRun = await fetch(`${base}/api/buddies/suggestions/antigravity-1/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(badRun.status).toBe(400)

      // 5. 1-click "Run suggestion" dispatches directly into native Buddy thread and auto-clears suggestion + urgent note
      const runRes = await fetch(`${base}/api/buddies/suggestions/${nativeId}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(runRes.status).toBe(200)
      const runPayload = await runRes.json() as { ok: boolean, sessionId: number, threadHref: string }
      expect(runPayload.ok).toBe(true)
      expect(runPayload.sessionId).toBe(sessionId)
      expect(runPayload.threadHref).toContain(`/s/${sessionId}`)

      // Wait briefly for fake driver turn to finish
      const deadline = Date.now() + 3_000
      while (dispatchedPrompts.length === 0 && Date.now() < deadline)
        await Bun.sleep(20)
      expect(dispatchedPrompts).toEqual(['Please run all package tests and summarize.'])

      // Verify suggestion and urgent note auto-cleared
      const afterRun = await fetch(`${base}/api/buddies/board`).then(r => r.json()) as {
        buddies: Array<{ id: string, suggestion: unknown }>
        overseerNotes: Array<{ level: string }>
      }
      expect(afterRun.buddies.find(b => b.id === nativeId)?.suggestion).toBeNull()
      expect(afterRun.overseerNotes.filter(n => n.level === 'urgent')).toHaveLength(0)

      // 6. Standing rules CRUD + Workday Progress HTTP routes
      const addRuleRes = await fetch(`${base}/api/buddies/rules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ category: 'stack', text: 'Keep STX scripts signal-based.' }),
      })
      expect(addRuleRes.status).toBe(201)
      const addedRule = (await addRuleRes.json() as { rule: { id: string } }).rule

      const patchRuleRes = await fetch(`${base}/api/buddies/rules/${addedRule.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ category: 'workflow', text: 'Keep STX scripts clean and reactive.' }),
      })
      expect(patchRuleRes.status).toBe(200)

      const deleteRuleRes = await fetch(`${base}/api/buddies/rules/${addedRule.id}`, { method: 'DELETE' })
      expect(deleteRuleRes.status).toBe(200)

      const wdRes = await fetch(`${base}/api/buddies/workday`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          headline: 'Shipped Buddies Board',
          items: [{ app: 'harness', status: 'shipped', summary: 'Completed Buddies Board & Overseer' }],
        }),
      })
      expect(wdRes.status).toBe(201)

      // 7. Summary endpoint and on-demand GitHub commits sync
      const summaryRes = await fetch(`${base}/api/buddies/summary`)
      expect(summaryRes.status).toBe(200)
      const summary = await summaryRes.json() as {
        totals: { nativeCount: number, externalCount: number, commitsToday: number, commitsSource: string }
      }
      expect(summary.totals.nativeCount).toBe(1)
      expect(summary.totals.externalCount).toBe(1)
      expect(summary.totals.commitsSource).toBe('local')

      const syncRes = await fetch(`${base}/api/buddies/commits/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      })
      expect(syncRes.status).toBe(200)
      const syncedPayload = await syncRes.json() as {
        ok: boolean
        synced: boolean
        totals: { commitsToday: number, commitsSource: string, githubLogin?: string }
      }
      expect(syncedPayload.ok).toBe(true)
      expect(syncedPayload.synced).toBe(true)
      expect(syncedPayload.totals.commitsToday).toBe(9)
      expect(syncedPayload.totals.commitsSource).toBe('github')
      expect(syncedPayload.totals.githubLogin).toBe('glennmichael123')

      // 8. Dismissing an attached suggestion via DELETE /api/buddies/suggestions/:buddyId
      const attachForDismiss = await fetch(`${base}/api/buddies/suggestions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          buddyId: nativeId,
          summary: 'Dismissable suggestion',
          prompt: 'Prompt to dismiss',
        }),
      })
      expect(attachForDismiss.status).toBe(201)
      const dismissRes = await fetch(`${base}/api/buddies/suggestions/${nativeId}`, { method: 'DELETE' })
      expect(dismissRes.status).toBe(200)
      const dismissBody = await dismissRes.json() as { ok: boolean, board: { totals: { suggestionsReady: number } } }
      expect(dismissBody.ok).toBe(true)
      expect(dismissBody.board.totals.suggestionsReady).toBe(0)

      // 9. SSR page /buddies renders cleanly without em-dashes
      const pageRes = await fetch(`${base}/buddies`)
      expect(pageRes.status).toBe(200)
      const html = await pageRes.text()
      expect(html).toContain('data-buddies-page')
      expect(html).toContain('Buddies Board')
      expect(html).toContain('Workday Progress')
      expect(html).not.toContain('—')

      // 10. Cross-site requests are refused with 403
      const crossSite = await fetch(`${base}/api/buddies/board`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      })
      expect(crossSite.status).toBe(403)
      const crossSiteSummary = await fetch(`${base}/api/buddies/summary`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      })
      expect(crossSiteSummary.status).toBe(403)
    }
    finally {
      await host.stop()
    }
  })

  it('blocks paired remote devices from host-only /buddies and /api/buddies/board routes', async () => {
    const host = await serve({
      port: 0,
      databasePath: dbPath,
      remote: true,
      localTokenPath: join(dir, 'local-token'),
    })
    try {
      const base = `http://127.0.0.1:${host.server.port}`
      const access = host.access!
      const pairing = access.openPairing()
      const device = await access.redeem(pairing.code, 'Phone')
      expect(device.ok).toBe(true)
      if (!device.ok) return

      for (const path of ['/buddies', '/api/buddies/board']) {
        const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${device.token}` } })
        expect(res.status).toBe(403)
      }

      const localRes = await fetch(`${base}/api/buddies/board`, {
        headers: { authorization: `Bearer ${access.localToken}` },
      })
      expect(localRes.status).toBe(200)
    }
    finally {
      await host.stop()
    }
  })

  it('resolves expected git identity from environment overrides cleanly', () => {
    expect(resolveExpectedGitIdentity({
      BUDDY_EXPECTED_GIT_NAME: 'Chris',
      BUDDY_EXPECTED_GIT_EMAIL: 'chris@example.com',
    })).toEqual({ name: 'Chris', email: 'chris@example.com' })
  })
})

it('asks GitHub for commits while a board is open, and not before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'buddies-github-'))
  const databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
  const asked: number[] = []
  const answered = Promise.withResolvers<void>()
  const host = await serve({
    port: 0,
    databasePath,
    buddies: {
      githubPollIntervalMs: 60_000,
      syncGitHubCommits: async () => {
        asked.push(Date.now())
        answered.resolve()
        return null
      },
    },
  })
  try {
    const base = `http://127.0.0.1:${host.server.port}`
    expect((await fetch(`${base}/health`)).status).toBe(200)
    expect((await fetch(`${base}/api/buddies/board`)).status).toBe(200)
    expect(asked).toHaveLength(0)

    const controller = new AbortController()
    const boards = await Promise.all([1, 2].map(() => fetch(`${base}/api/buddies/stream`, { signal: controller.signal })))
    await answered.promise
    expect(boards.map(({ status }) => status)).toEqual([200, 200])
    // The second board shows what the first one asked for.
    expect(asked).toHaveLength(1)
    controller.abort()
  }
  finally {
    host.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
