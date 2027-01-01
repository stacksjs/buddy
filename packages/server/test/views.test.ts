import type { HarnessEvent } from '@buddy/contract'
import type { HarnessState, ProfileState, SessionState, TurnState } from '@buddy/engine'
import type { ViewProps } from '../src/views'
import { describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, emptyState } from '@buddy/engine'
import { ThreadMessageIndex } from '../src/thread-message-index'
import { recentSearchThreads, searchThreadMentions, searchThreads, threadSearchPickQuery } from '../src/thread-search'
import { THREAD_SEARCH_PICK_WINDOW_MS, ThreadSearchHistory } from '../src/thread-search-history'
import { insertResponses, keepRenderedMarkdown, renderHarnessTemplate, renderHarnessView, viewProps } from '../src/views'

/**
 * A turn with every field the projection sets.
 *
 * Built through one helper rather than as literals: a hand-written fixture
 * drifts the moment `TurnState` gains a field, and it fails as a crash inside
 * `viewProps` rather than as a message about the fixture. `toolCalls` is
 * exactly how that happened.
 */
function turn(overrides: Partial<TurnState> = {}): TurnState {
  return {
    id: 1,
    role: 'user',
    status: 'running',
    prompt: 'refactor the parser',
    response: 'working',
    toolCalls: [],
    tokensIn: 0,
    tokensOut: 0,
    cost: 0,
    ...overrides,
  }
}

/**
 * A session with every field the projection sets.
 *
 * Same reasoning as `turn()`, and the same lesson learned twice: a literal here
 * silently rots the moment `SessionState` gains a field, and it surfaces as a
 * crash inside `viewProps` rather than as a message about the fixture.
 * `checkpoints` is the second field to do that.
 */
function session(overrides: Partial<SessionState> = {}): SessionState {
  return {
    id: 100,
    workspaceId: 10,
    driverKind: 'claude',
    model: '',
    providerSessionId: '',
    state: 'running',
    lastSeq: 3,
    turns: [turn()],
    checkpoints: [],
    followUps: { entries: [], held: false },
    pendingApprovals: [],
    pendingInputs: [],
    isolate: false,
    worktreePath: '',
    branch: '',
    ...overrides,
  }
}

/** Likewise for profiles, whose icon/tint/position arrived the same way. */
function profile(overrides: Partial<ProfileState> = {}): ProfileState {
  return { id: 1, name: 'Personal', icon: '', tint: '', position: 0, workspaceIds: [10, 11], mcpServers: [], ...overrides }
}

function stateWith(): HarnessState {
  const state = emptyState()
  state.profiles.set(1, profile())
  state.profiles.set(2, profile({ id: 2, name: 'Stacks', workspaceIds: [20] }))
  state.workspaces.set(10, { id: 10, profileId: 1, path: '/Users/chris/Code/alpha', trusted: true })
  state.workspaces.set(11, { id: 11, profileId: 1, path: '/Users/chris/Code/beta', trusted: false })
  state.workspaces.set(20, { id: 20, profileId: 2, path: '/Users/chris/Code/stacks', trusted: true })

  state.sessions.set(100, session())
  state.sessions.set(200, session({ id: 200, workspaceId: 20, state: 'idle', lastSeq: 1, turns: [] }))
  return state
}

it('renders transcript markup in threads and keeps settled responses out of client setup', async () => {
  const state = stateWith()
  const response = 'settled-transcript-render-fixture'
  state.sessions.set(100, session({ turns: [
    turn({ status: 'complete', response }),
    turn({ id: 2, response: 'live-transcript-render-fixture' }),
  ] }))

  const previousCwd = process.cwd()
  try {
    process.chdir(join(import.meta.dir, '../../..'))
    const html = await renderHarnessView(viewProps(state, { sessionId: 100, serverUrl: 'ws://localhost/ws' }))
    expect(html).toContain(response)
    expect(html).toContain('data-turn="1" id="turn-1"')
    expect(html).toContain('data-turn="2" id="turn-2" data-live')
    expect(html).toContain('live-transcript-render-fixture')
    expect(html).toContain('data-response-pending')
    const draft = await renderHarnessView(viewProps(state, { workspaceId: 10, freshDraft: true, serverUrl: 'ws://localhost/ws' }))
    expect(draft).toContain('data-workspace-draft')
    expect(draft).not.toContain('data-response-pending')
    let setup = ''
    new HTMLRewriter().on('script', { text(chunk) { setup += chunk.text } }).transform(html!)
    expect(setup).not.toContain(response)
    // A declared value that renders as undefined never reaches the page, and the first
    // line that reads it stops the whole workspace from starting.
    const view = readFileSync('resources/views/buddy.stx', 'utf8')
    const declared = view.slice(view.indexOf('defineClientPayload({')).split('\n})')[0]!.split('\n').slice(1).map(line => line.trim().replace(/,$/u, '')).filter(Boolean)
    expect(declared.length).toBeGreaterThan(50)
    // The page setup receives one value per declared name, so a short list is a dropped name.
    const call = /return window\.__stx_page_factory_\w+\((\[.*\])\)\.apply\(this, arguments\);/u.exec(setup)
    const values = new Function('window', 'document', `return ${call![1]}`)(
      { __STX_CLIENT_PAYLOAD__: new Proxy({}, { get: () => 'null' }) }, {}) as unknown[]
    expect(values).toHaveLength(declared.length)
  }
  finally { process.chdir(previousCwd) }
})

it('writes each response into its own element and leaves the rest of the page alone', () => {
  const element = (id: number, live = '') => `<div class="transcript-markdown" data-response${live} data-ssr-response="${id}"></div>`
  const page = `<p title="a > b">one</p>${element(1)}<i>two</i>${element(2)}${element(3)}${element(4, ' data-live-response')}<p>end</p>`
  const html = insertResponses(page, new Map([
    ['1', { response: 'first $& $1', status: 'complete' }],
    ['3', { response: 'full', finalResponse: 'answer', status: 'complete' }],
    ['4', { response: '"a" & <b>&amp;', status: 'running' }],
  ]), source => `<p>${Bun.escapeHTML(source)}</p>`)

  expect(html).toContain('data-ssr-response="1"><p>first $&amp; $1</p></div><i>two</i>')
  expect(html).toContain(element(2))
  expect(html).toContain('data-ssr-response="3" data-response-variant="full"><p>full</p></div><div class="transcript-markdown" data-response data-response-variant="answer"><p>answer</p></div>')
  expect(html.startsWith('<p title="a > b">one</p>')).toBe(true)
  expect(html.endsWith('</div><p>end</p>')).toBe(true)

  let source = ''
  new HTMLRewriter().on('[data-live-response]', { element(live) { source = live.getAttribute('data-response-source')! } }).transform(html)
  const decoded = source.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
  expect(JSON.parse(decoded)).toBe('"a" & <b>&amp;')
  expect(insertResponses(page, new Map(), String)).toBe(page)
})

it('renders a finished response once and a running one every time', () => {
  const rendered: string[] = []
  const render = (source: string) => {
    rendered.push(source)
    return source.toUpperCase()
  }
  const finished = keepRenderedMarkdown(render, 20)
  const page = '<div data-ssr-response="1"></div><div data-ssr-response="2"></div>'
  const turns = new Map([['1', { response: 'done', status: 'complete' as const }], ['2', { response: 'live', status: 'running' as const }]])
  for (let visit = 0; visit < 2; visit++)
    expect(insertResponses(page, turns, render, finished)).toBe('<div data-ssr-response="1">DONE</div><div data-ssr-response="2">LIVE</div>')
  expect(rendered).toEqual(['done', 'live', 'live'])

  // Those shown longest ago go first, and one too long to keep is still shown.
  rendered.length = 0
  for (const text of ['next', 'done', 'last', 'done', 'next', 'longer than the limit']) expect(finished(text)).toBe(text.toUpperCase())
  expect(rendered).toEqual(['next', 'last', 'next', 'longer than the limit'])
})

describe('the compiled thread page', () => {
  const componentStyle = /<style data-stx-scoped[^>]*>[\s\S]*?<\/style>/g

  /** What a reader gets. Which shared files hold the client code, and spaces inside tags, may differ. */
  const visible = (html: string): string => html
    .replace(/<script\b[^>]*data-stx-csp[^>]*>[\s\S]*?<\/script>/g, '')
    .replace(/<link data-css="generated"[^>]*>/g, '')
    .replace(componentStyle, '')
    .replace(/<script\b[^>]* data-stx-modules[^>]* src="[^"]*"[^>]*><\/script>/g, '')
    .replace(/<[a-z][^>]*>/gi, tag => tag.replace(/\s+/g, ' ').replace(/ (\/?>)$/, '$1'))
    .replace(/\s*\n\s*/g, '\n')

  const tools = [
    { callId: 'a', name: 'Bash', detail: 'grep "<b>" & \'x\'', ok: true },
    { callId: 'b', name: 'Edit', detail: 'src/parser.ts', ok: false },
    { callId: 'c', name: 'Read', ok: null },
  ]
  const threads: Record<string, Partial<SessionState>> = {
    'a running turn with tools': { turns: [turn({ toolCalls: tools })] },
    'finished, stopped and failed turns': {
      state: 'failed',
      lastError: 'The agent stopped <unexpectedly>',
      turns: [
        turn({ status: 'complete', response: '# Done\n\n- `one`\n- {{ two }}', finalResponse: 'Done', toolCalls: tools.slice(0, 2), tokensIn: 1200, tokensOut: 80 }),
        turn({ id: 2, status: 'interrupted', prompt: 'and {{ then }} @if(x)' }),
        turn({ id: 3, status: 'failed', prompt: '<script>alert(1)</script>', response: '' }),
      ],
    },
    'a question and queued messages': {
      state: 'awaiting-input',
      pendingInputs: [{ requestId: 'q', turnId: 1, outcome: 'pending', questions: [{ id: 'one', kind: 'choice', header: 'Scope', question: 'Which "parser"?', options: [{ label: 'Old', value: 'old', description: 'Keep it' }, { label: 'New', value: 'new', description: '' }] }] }],
      followUps: { entries: [{ id: 'f', text: 'then run the tests' }], held: true },
    },
    'an empty thread in a worktree': { state: 'idle', turns: [], isolate: true, worktreePath: '/tmp/tree', branch: 'fix/parser' },
  }

  it('is the page a full render gives, for every kind of thread', async () => {
    const previousCwd = process.cwd()
    const warned = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      process.chdir(join(import.meta.dir, '../../..'))
      const page = join(process.cwd(), 'resources/views/buddy.stx')
      const pages: ViewProps[] = Object.values(threads).map((overrides) => {
        const state = stateWith()
        state.sessions.set(100, session(overrides))
        return viewProps(state, { sessionId: 100, serverUrl: 'ws://localhost/ws' })
      })
      pages.push(viewProps(stateWith(), { workspaceId: 10, freshDraft: true, serverUrl: 'ws://localhost/ws' }))
      // The build compiles the page for an install with nothing in it, and every other install fills that one in.
      pages.unshift(viewProps(emptyState(), { serverUrl: 'ws://localhost/ws' }))
      // The browser module is linked in the head, from a page that is first compiled without it.
      pages.push({ ...pages[1]!, codecUrl: '/_stx/codec.1234abcd.js' })
      for (const props of pages) {
        const values = props as unknown as Record<string, unknown>
        const planned = await renderHarnessTemplate(page, values, { externalizePageSetup: true, pagePlans: true, debug: true })
        const full = await renderHarnessTemplate(page, values, { externalizePageSetup: true, pagePlans: false, debug: true })
        expect(visible(planned)).toBe(visible(full))
        // A compiled page may keep the style of a component this one does not show. It has all the others, in order.
        const styles: string[] = full.match(componentStyle) ?? []
        expect((planned.match(componentStyle) ?? []).filter(style => styles.includes(style))).toEqual(styles)
      }
      // Falling back to a full render would pass the comparison and lose the speed.
      expect(warned.mock.calls.filter(([message]) => /plan:/.test(String(message)))).toEqual([])
    }
    finally {
      warned.mockRestore()
      process.chdir(previousCwd)
    }
  }, 60_000)
})

it('renders both handoff endpoints as text and retains the divider for old turns', async () => {
  const state = stateWith()
  const providerHandoff: NonNullable<TurnState['providerHandoff']> = {
    from: { driverKind: 'pi', account: 'Work <i data-handoff-markup>', model: 'local-fixture/scratch' },
    to: { driverKind: 'pi', account: 'Alternate & team {{ account }}', model: 'alternate-engine-id', modelName: 'Friendly <model>' },
  }
  state.sessions.set(100, session({ turns: [
    turn({ status: 'complete', switchedProvider: 'claude' }),
    turn({ id: 2, status: 'complete', switchedProvider: 'pi', providerHandoff }),
    turn({ id: 3, switchedProvider: 'pi', providerHandoff, freshContext: true }),
  ] }))

  const previousCwd = process.cwd()
  try {
    process.chdir(join(import.meta.dir, '../../..'))
    const html = await renderHarnessView(viewProps(state, { sessionId: 100, serverUrl: 'ws://localhost/ws' }))
    expect(html).toContain('Continued with Claude Code')
    expect(html).toContain('Context handoff')
    expect(html).toContain('Provider switch')
    expect(html?.match(/Pi · Work &lt;i data-handoff-markup&gt; · local-fixture\/scratch/gu)).toHaveLength(2)
    expect(html?.match(/Pi · Alternate &amp; team \{<!---->\{ account \}\} · Friendly &lt;model&gt;/gu)).toHaveLength(2)
    expect(html).not.toContain('<i data-handoff-markup>')
    expect(html).not.toContain('<model>')
    expect(html).not.toContain('alternate-engine-id')
  }
  finally { process.chdir(previousCwd) }
})

it('server-renders a legacy handoff model label as literal text', async () => {
  const state = stateWith()
  const modelName = 'Friendly <model> {{ model }}'
  const created = apply(state, { seq: 1, sessionId: 100, at: 1, commandId: 'legacy-create',
    payload: { type: 'session.created', workspaceId: 10, driverKind: 'codex' } })
  const switched = apply(created, { seq: 2, sessionId: 100, at: 2, commandId: 'legacy-switch',
    payload: { type: 'session.provider-switched', afterTurnId: 0, driverKind: 'pi', model: 'fixture/raw-model', reasoningEffort: 'high' } })
  const replayed = apply(switched, { seq: 3, sessionId: 100, at: 2, commandId: 'legacy-switch',
    payload: {
      type: 'turn.started', turnId: 1, role: 'user', text: 'Continue here.', switchedProvider: 'pi',
      providerHandoff: { from: { driverKind: 'codex' }, to: { driverKind: 'pi', model: 'fixture/raw-model', modelName } },
    } })
  const previousCwd = process.cwd()
  try {
    process.chdir(join(import.meta.dir, '../../..'))
    const html = await renderHarnessView(viewProps(replayed, { sessionId: 100, serverUrl: 'ws://localhost/ws' }))
    const label = html?.match(/<span[^>]*data-model-picker-label[^>]*>(.*?)<\/span>/su)?.[1]
    expect(label).toBe('Friendly &lt;model&gt; {<!---->{ model }} · High')
    expect(html?.match(/<button[^>]*data-model-picker-trigger[^>]*>/su)?.[0]).toContain('aria-describedby="draft-model-label"')
  }
  finally { process.chdir(previousCwd) }
})

describe('thread search', () => {
  it('shortlists indexed message threads while keeping changed transcripts and short queries searchable', async () => {
    const state = stateWith()
    state.sessions.set(100, session({ turns: [turn({ response: 'E\u0301cole fermée and John’s report with the literal "api" name' })] }))
    state.sessions.set(101, session({ id: 101, turns: [turn({ response: 'Routine deployment notes' })] }))
    state.sessions.set(200, session({ id: 200, workspaceId: 20, turns: [turn({ response: 'École report' })] }))
    const index = new ThreadMessageIndex()
    const candidates = (terms: readonly string[]) => index.candidates(state, terms)
    try {
      expect(candidates(['ecole'])?.size).toBe(3)
      const until = async (condition: () => boolean) => {
        const deadline = Date.now() + 2000
        while (!condition() && Date.now() < deadline) await Bun.sleep(20)
        expect(condition()).toBe(true)
      }
      await until(() => !candidates(['ecole'])?.has(101))
      expect(candidates(['ecole'])).toEqual(new Set([100, 200]))
      expect(searchThreads(state, 1, "ecole John's", undefined, 0, true, candidates))
        .toEqual(searchThreads(state, 1, "ecole John's", undefined, 0, true))
      expect(candidates(['"api"'])).toEqual(new Set([100]))
      expect(candidates(['部署'])).toBeUndefined()
      expect(candidates(['no matching prose'])).toEqual(new Set())

      const delta = { seq: 2, sessionId: 101, commandId: 'message-index-delta', at: 2,
        payload: { type: 'assistant.delta', turnId: 1, text: ' Recording the checksum now.' } } as const
      apply(state, delta)
      index.observe([delta])
      expect(candidates(['checksum'])).toEqual(new Set([101]))
      expect(searchThreads(state, 1, 'checksum', undefined, 0, true, candidates)[0]?.id).toBe(101)
      await until(() => !candidates(['ecole'])?.has(101))
      expect(candidates(['checksum'])).toEqual(new Set([101]))

      const deleted: HarnessEvent = { seq: 3, sessionId: 0, commandId: 'message-index-delete', at: 3,
        payload: { type: 'profile.deleted', profileId: 2, workspaceIds: [20], sessionIds: [200] } }
      apply(state, deleted)
      index.observe([deleted])
      await until(() => !candidates(['ecole'])?.has(200))
      expect(candidates(['ecole'])).toEqual(new Set([100]))

      state.sessions.set(102, session({ id: 102, turns: [turn({ response: 'x'.repeat(256_000) + ' quartz marker' })] }))
      index.observe([{ seq: 1, sessionId: 102, commandId: 'message-index-large', at: 4,
        payload: { type: 'session.created', workspaceId: 10, driverKind: 'claude' } }])
      await Bun.sleep(100)
      expect(searchThreads(state, 1, 'quartz', undefined, 0, true, candidates)[0]?.id).toBe(102)
    }
    finally { index.close() }
  })

  it('lists up to twelve recent threads by activity or saved open within the profile', () => {
    const state = stateWith()
    for (let id = 101; id <= 114; id++)
      state.sessions.set(id, session({ id, lastActivityAt: id, navigation: { title: `Report ${id}` } }))
    state.sessions.set(113, session({ id: 113, lastActivityAt: 250, navigation: { archivedAt: 240 } }))
    const history = new Map([
      [100, { openedAt: 175, score: 1, picks: [] }],
      [200, { openedAt: 200, score: 1, picks: [] }],
    ])
    const recent = recentSearchThreads(state, 1, 114, history)
    expect(recent.map(result => result.id)).toEqual([100, 112, 111, 110, 109, 108, 107, 106, 105, 104, 103, 102])
    expect(recent[1]).toEqual({ id: 112, title: 'Report 112', project: 'alpha' })
    expect(recentSearchThreads(state, 2, undefined, history).map(result => result.id)).toEqual([200])
  })

  it('ranks a prior selection with the same query after restart and expires that preference', () => {
    const state = stateWith()
    const now = Date.parse('2026-11-30T12:00:00Z')
    state.sessions.set(100, session({ lastActivityAt: now - 28 * 86_400_000, navigation: { title: 'École notes' } }))
    state.sessions.set(101, session({ id: 101, lastActivityAt: now, navigation: { title: 'École planning' } }))
    const directory = mkdtempSync(join(tmpdir(), 'harness-thread-search-history-'))
    const path = join(directory, 'history.sqlite')
    let history = new ThreadSearchHistory(path)
    const order = (query: string, at: number) => searchThreads(state, 1, query, history.read(1), at).map(result => result.id)
    try {
      expect(order('ecole', now)).toEqual([101, 100])
      history.record(1, 100, now, '')
      history.record(1, 100, now + 500, threadSearchPickQuery(' ÉCOLE '))
      expect(history.read(1).get(100)?.score).toBe(1)
      expect(order('ecole', now + 500)).toEqual([100, 101])
      history.close()
      history = new ThreadSearchHistory(path)
      expect(order('éco', now + 1000)).toEqual([100, 101])
      expect(history.read(2).size).toBe(0)
      expect(order('École', now + 501 + THREAD_SEARCH_PICK_WINDOW_MS)).toEqual([101, 100])
      history.clearProfile(1)
      expect(history.read(1).size).toBe(0)
      state.sessions.set(100, session({ lastActivityAt: now, navigation: { title: 'École notes' } }))
      history.record(1, 100, now, '')
      history.record(1, 100, now + 60_000, '')
      expect(history.read(1).get(100)?.score).toBe(1)
      history.record(1, 100, now + 600_000, '')
      expect(history.read(1).get(100)?.score).toBeGreaterThan(1)
      expect(order('ecole', now + 600_000)).toEqual([100, 101])
    }
    finally {
      history.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('ranks titles, projects and branches ahead of message hits within one profile', () => {
    const state = stateWith()
    state.sessions.set(101, session({ id: 101, workspaceId: 11, turns: [turn({ prompt: 'Investigation notes', response: 'parser issue is reproduced' })] }))
    state.sessions.set(100, session({ turns: [turn({ prompt: 'Release notes' })], branch: 'fix/parser' }))
    state.sessions.set(200, session({ id: 200, workspaceId: 20, turns: [turn({ response: 'also a parser issue' })] }))

    expect(searchThreads(state, 1, 'PARSER')).toEqual([
      { id: 100, project: 'alpha', title: 'Release notes', detail: {
        label: 'Branch', parts: [{ text: 'fix/' }, { text: 'parser', matched: true }],
      } },
      { id: 101, project: 'beta', title: 'Investigation notes', turnId: 1, excerpt: 'parser issue is reproduced', detail: {
        label: 'Agent', parts: [{ text: 'parser', matched: true }, { text: ' issue is reproduced' }],
      } },
    ])
    expect(searchThreads(state, 1, 'issue parser').map(({ id, turnId }) => ({ id, turnId }))).toEqual([{ id: 101, turnId: 1 }])
    expect(searchThreads(state, 2, 'alpha')).toEqual([])
    expect(searchThreads(state, 99, 'parser')).toEqual([])
  })

  it('reserves palette space for message-only matches when the thread group is full', () => {
    const state = stateWith()
    state.sessions.clear()
    for (let id = 1; id <= 24; id++)
      state.sessions.set(id, session({ id, navigation: { title: `Manifest report ${id}` },
        turns: [turn({ response: 'Publish the signed manifest' })] }))
    for (let id = 25; id <= 38; id++)
      state.sessions.set(id, session({ id, navigation: { title: `Deployment ${id}` },
        turns: [turn({ response: 'Publish the signed manifest' })] }))
    const results = searchThreads(state, 1, 'manifest', undefined, 0, true)
    expect(results.slice(0, 20).every(result => !result.turnId)).toBe(true)
    expect(results.slice(20)).toHaveLength(10)
    expect(results.slice(20).every(result => result.id >= 25 && result.turnId === 1)).toBe(true)
    expect(searchThreads(state, 1, 'manifest')).toHaveLength(24)
  })

  it('keeps an exact title and whole title words ahead of popular branch and project hits', () => {
    const state = stateWith()
    const now = Date.parse('2026-11-30T12:00:00Z')
    state.sessions.clear()
    state.workspaces.set(11, { id: 11, profileId: 1, path: '/fixture/Build', trusted: true })
    state.sessions.set(100, session({ navigation: { title: 'Build' } }))
    state.sessions.set(101, session({ id: 101, navigation: { title: 'Review the build' } }))
    state.sessions.set(102, session({ id: 102, navigation: { title: 'Builder notes' } }))
    state.sessions.set(103, session({ id: 103, navigation: { title: 'Feature log' }, branch: 'fix/build' }))
    state.sessions.set(104, session({ id: 104, workspaceId: 11, navigation: { title: 'Weekly review' } }))
    const history = new Map([
      [103, { openedAt: now, score: 10, picks: [{ query: 'build', at: now }] }],
      [104, { openedAt: now, score: 10, picks: [{ query: 'build', at: now }] }],
      [102, { openedAt: now, score: 10, picks: [{ query: 'builder', at: now }] }],
    ])
    expect(searchThreads(state, 1, 'Build', history, now).map(result => result.id)).toEqual([100, 102, 101, 103, 104])
    expect(searchThreads(state, 1, 'Build').map(result => result.id)).toEqual([100, 101, 102, 103, 104])
  })

  it('matches joined title words and only falls back to typos without a word-start hit', () => {
    const state = stateWith()
    state.sessions.clear()
    state.sessions.set(100, session({ navigation: { title: 'VS Code setup' } }))
    state.sessions.set(101, session({ id: 101, navigation: { title: 'Builder notes' } }))
    expect(searchThreads(state, 1, 'vscode')[0]?.titleParts).toEqual([
      { text: 'VS', matched: true }, { text: ' ' }, { text: 'Code', matched: true }, { text: ' setup' },
    ])
    expect(searchThreads(state, 1, 'buidl')[0]?.title).toBe('Builder notes')
    state.sessions.set(102, session({ id: 102, navigation: { title: 'Buidl is an internal project' } }))
    expect(searchThreads(state, 1, 'buidl').map(result => result.id)).toEqual([102])
    state.sessions.set(103, session({ id: 103, navigation: { title: 'Release checklist' }, branch: 'fix/parser' }))
    expect(searchThreads(state, 1, 'parsre')[0]?.detail).toEqual({
      label: 'Branch',
      parts: [{ text: 'fix/' }, { text: 'parser', matched: true }],
    })
  })

  it('ranks whole message words above prefixes and picks the strongest matching turn', () => {
    const state = stateWith()
    state.sessions.clear()
    state.sessions.set(100, session({ navigation: { title: 'Compiler review' }, turns: [
      turn({ id: 1, prompt: 'Investigate Rust performance' }),
      turn({ id: 2, response: 'We trust the measurements, and the new compiler is rusty.' }),
    ] }))
    state.sessions.set(101, session({ id: 101, navigation: { title: 'Weekly notes' }, lastActivityAt: 100, turns: [
      turn({ id: 3, response: 'We trust the build' }),
    ] }))
    state.sessions.set(102, session({ id: 102, navigation: { title: 'Platform updates' }, turns: [
      turn({ id: 4, response: 'Rust is ready' }),
      turn({ id: 5, response: 'Review the Rust release' }),
    ] }))
    state.sessions.set(103, session({ id: 103, navigation: { title: 'Signature check' }, turns: [
      turn({ id: 6, response: 'Inspect drafts and hash 7cafe52bb8' }),
    ] }))
    expect(searchThreads(state, 1, 'rust', undefined, 1_000_000_000).map(({ id, turnId }) => [id, turnId]))
      .toEqual([[102, 5], [100, 1], [101, 3]])
    expect(searchThreads(state, 1, 'fts')).toEqual([])
    expect(searchThreads(state, 1, 'cafe')).toEqual([])
    expect(searchThreads(state, 1, '7cafe')[0]?.turnId).toBe(6)
  })

  it('prefers a phrase and favors the user’s message when matches have equal quality', () => {
    const state = stateWith()
    state.sessions.clear()
    state.sessions.set(100, session({ navigation: { title: 'Build checklist' }, turns: [
      turn({ id: 1, prompt: 'Inspect the signed manifest before rollout' }),
      turn({ id: 2, response: 'The signed manifest is ready' }),
    ] }))
    state.sessions.set(101, session({ id: 101, navigation: { title: 'Environment review' }, turns: [
      turn({ id: 3, response: 'The manifest was signed this morning' }),
      turn({ id: 4, response: 'Check whether the manifest was signed yesterday' }),
    ] }))
    state.sessions.set(102, session({ id: 102, navigation: { title: 'Draft record' }, turns: [
      turn({ id: 5, response: 'See [the report](https://fixture.invalid/signed-manifest)' }),
    ] }))
    const results = searchThreads(state, 1, 'signed manifest')
    expect(results.map(({ id, turnId }) => [id, turnId])).toEqual([[100, 1], [101, 4]])
    expect(results[0]?.detail?.label).toBe('You')
    expect(searchThreads(state, 1, 'the report')[0]?.excerpt).toBe('See the report')
  })

  it('matches search punctuation literally and requires longer words for message search', () => {
    const state = stateWith()
    state.sessions.set(100, session({ turns: [turn({ response: 'Literal [api] notes, 字形' })] }))
    expect(searchThreads(state, 1, '[api]')).toMatchObject([{ id: 100, turnId: 1 }])
    expect(searchThreads(state, 1, 'api.*')).toEqual([])
    expect(searchThreads(state, 1, 'ap')).toEqual([])
    expect(searchThreads(state, 1, '字形')).toMatchObject([{ id: 100, turnId: 1 }])
  })

  it('finds accented words and curly apostrophes while keeping the original message', () => {
    const state = stateWith()
    const first = 'E\u0301cole fermée à Lyon'
    const second = '部署 John’s service after migration'
    state.sessions.set(100, session({ turns: [
      turn({ prompt: 'Weekly notes' }),
      turn({ id: 2, prompt: first }),
      turn({ id: 3, response: second }),
    ] }))

    expect(searchThreads(state, 1, 'fermée ec')).toMatchObject([{ id: 100, turnId: 2, excerpt: first }])
    expect(searchThreads(state, 1, 'fermée e')[0]?.detail).toEqual({
      label: 'You',
      parts: [
        { text: 'E\u0301', matched: true }, { text: 'col' }, { text: 'e', matched: true }, { text: ' ' },
        { text: 'fermée', matched: true }, { text: ' à Lyon' },
      ],
    })
    expect(searchThreads(state, 1, 'ECOLE fermee')).toMatchObject([{ id: 100, turnId: 2, excerpt: first }])
    expect(searchThreads(state, 1, "部署 John's")).toMatchObject([{ id: 100, turnId: 3, excerpt: second }])
    expect(searchThreads(state, 1, "部署 John's John")[0]?.detail).toEqual({
      label: 'Agent',
      parts: [{ text: '部署', matched: true }, { text: ' ' }, { text: 'John’s', matched: true }, { text: ' service after migration' }],
    })
    expect(searchThreads(state, 1, '部署 John’s')).toMatchObject([{ id: 100, turnId: 3, excerpt: second }])
    expect(searchThreads(state, 1, '部署 service Lyon')).toEqual([])

    state.sessions.set(101, session({ id: 101, navigation: { title: 'École John’s notes' } }))
    expect(searchThreads(state, 1, "ecole John's")).toEqual([{ id: 101, title: 'École John’s notes', project: 'alpha', titleParts: [
      { text: 'École', matched: true }, { text: ' ' }, { text: 'John’s', matched: true }, { text: ' notes' },
    ] }])
    expect(searchThreadMentions(state, 1, "ecole John's")).toEqual([{ id: 101, title: 'École John’s notes', project: 'alpha' }])
  })

  it('locates excerpts after decomposed accents without removing marks from other scripts', () => {
    const state = stateWith()
    const preceding = 'e\u0301'.repeat(120)
    state.sessions.set(100, session({ turns: [turn({ response: preceding + ' École की schedule' })] }))

    expect(searchThreads(state, 1, 'ecole की')[0]?.excerpt).toEndWith('École की schedule')
    expect(searchThreads(state, 1, 'ecole कि')).toEqual([])
  })

  it('includes a long query match in full before clipping the excerpt', () => {
    const state = stateWith()
    const identifier = 'identifier_'.repeat(10)
    state.sessions.set(100, session({ turns: [turn({ response: 'Match ' + identifier + ' and more.' })] }))

    expect(searchThreads(state, 1, identifier)[0]?.detail).toEqual({
      label: 'Agent',
      parts: [{ text: 'Match ' }, { text: identifier, matched: true }, { text: '…' }],
    })
  })

  it('finds saved pull request checkouts and links by exact repository and number', () => {
    const state = stateWith()
    const pull = { repository: 'Fixture/notebook', repositoryKey: 'root', number: 7 }
    state.sessions.set(100, session({ pullRequest: { ...pull, commit: 'fixture-commit' } }))
    state.sessions.set(101, session({ id: 101, linkedPullRequests: [{ ...pull, repository: 'fixture/another' }] }))
    state.sessions.set(102, session({ id: 102, linkedPullRequests: [{ ...pull, number: 70 }] }))
    state.sessions.set(103, session({ id: 103, linkedPullRequests: [pull], navigation: { archivedAt: 1 } }))
    state.sessions.set(200, session({ id: 200, workspaceId: 20, linkedPullRequests: [pull] }))

    for (const query of ['7', '#7', 'PR 7', 'pull request #7']) {
      expect(searchThreads(state, 1, query)).toMatchObject([
        { id: 101, pullRequest: 'fixture/another#7' },
        { id: 100, pullRequest: 'Fixture/notebook#7' },
      ])
    }
    for (const query of ['fixture/Notebook#7', 'https://github.com/fixture/notebook/pull/7#discussion']) {
      expect(searchThreads(state, 1, query)).toMatchObject([{ id: 100, pullRequest: 'Fixture/notebook#7' }])
    }
    expect(searchThreads(state, 1, 'fixture/missing#7')).toEqual([])
    for (let id = 300; id < 330; id++)
      state.sessions.set(id, session({ id, turns: [turn({ prompt: 'Sprint 7 notes' })] }))
    expect(searchThreads(state, 1, '7').slice(0, 2).map(result => result.id)).toEqual([101, 100])
  })

  it('matches the newest linked pull request titles without losing older references', () => {
    const state = stateWith()
    const reference = { repository: 'fixture/notebook', repositoryKey: 'root' }
    state.sessions.set(100, session({ linkedPullRequests: [
      { ...reference, number: 7, title: 'Index the microfiche', titleUpdatedAt: 1 },
      { ...reference, number: 8, title: 'Replace staging records', titleUpdatedAt: 2 },
      { ...reference, number: 9, title: 'Preserve server receipts', titleUpdatedAt: 3 },
      { ...reference, number: 10, title: 'Improve Cache cancellation', titleUpdatedAt: 4 },
    ] }))
    state.sessions.set(200, session({ id: 200, workspaceId: 20, linkedPullRequests: [
      { ...reference, number: 11, title: 'Cache cancellation', titleUpdatedAt: 5 },
    ] }))

    expect(searchThreads(state, 1, 'cache alpha')).toMatchObject([{
      id: 100, pullRequest: 'fixture/notebook#10',
      detail: { label: 'Pull request',
        parts: [{ text: 'Improve ' }, { text: 'Cache', matched: true }, { text: ' cancellation' }] },
    }])
    expect(searchThreads(state, 1, 'microfiche')).toEqual([])
    expect(searchThreads(state, 1, '#7')).toMatchObject([{ id: 100, pullRequest: 'fixture/notebook#7' }])
  })
})

describe('viewProps — shaping the read model for the page', () => {
  it('groups sessions under the profile that owns their workspace', () => {
    const props = viewProps(stateWith(), { serverUrl: 'ws://x/ws' })

    const personal = props.profiles.find(p => p.name === 'Personal')!
    const stacks = props.profiles.find(p => p.name === 'Stacks')!

    // The sidebar swipes between profiles, so a session list that ignored the
    // grouping would show every project at once.
    expect(personal.sessions.map(s => s.id)).toEqual([100])
    expect(stacks.sessions.map(s => s.id)).toEqual([200])
  })

  it('renders the host settings and the keyboard defaults the page needs', () => {
    const state = stateWith()
    state.settings = { ...state.settings, defaultDriver: 'codex', followUpBehavior: 'steer' }
    const props = viewProps(state, { serverUrl: 'ws://x/ws' })

    // Rendered, not read from the browser store: the page must paint this
    // host's answer rather than one client's and then correct itself.
    expect(props.hostSettings).toEqual(state.settings)
    expect(props.hostSettings).toMatchObject({ defaultDriver: 'codex', followUpBehavior: 'steer' })
    // A copy, so a later render cannot be served a settings object the page
    // mutated.
    expect(props.hostSettings).not.toBe(state.settings)

    const search = props.keybindings.find(binding => binding.id === 'thread.search')!
    expect([search.chord, search.apple, search.other, search.aria])
      .toEqual(['Mod+K', '⌘K', 'Ctrl+K', 'Meta+K Control+K'])
  })

  it('names a session by its first prompt', () => {
    const props = viewProps(stateWith(), { serverUrl: 'ws://x/ws' })
    expect(props.profiles.find(p => p.name === 'Personal')!.sessions[0]!.title)
      .toBe('refactor the parser')
  })

  it('calls a session with no turns new, not by its hash', () => {
    const props = viewProps(stateWith(), { serverUrl: 'ws://x/ws' })
    expect(props.profiles.find(p => p.name === 'Stacks')!.sessions[0]!.title).toBe('New session')
  })

  it('shows a workspace by its last path segment, not the absolute path', () => {
    const props = viewProps(stateWith(), { serverUrl: 'ws://x/ws' })
    expect(props.profiles.find(p => p.name === 'Personal')!.workspaces.map(w => w.name))
      .toEqual(['alpha', 'beta'])
  })

  it('opens on the first profile when none is named', () => {
    const props = viewProps(stateWith(), { serverUrl: 'ws://x/ws' })
    expect(props.activeProfile).toBe('1')
  })

  it('selects a deep-linked workspace and its owning profile for a new session', () => {
    const props = viewProps(stateWith(), { workspaceId: 20, profileId: 1, serverUrl: 'ws://x/ws' })
    expect(props.activeSession).toBeNull()
    expect(props.activeProfile).toBe('2')
    expect(props.draftWorkspace).toEqual({ id: 20, name: 'stacks', trusted: true })
  })

  it('keeps an explicitly selected untrusted workspace visible', () => {
    const props = viewProps(stateWith(), { workspaceId: 11, serverUrl: 'ws://x/ws' })
    expect(props.draftWorkspace).toEqual({ id: 11, name: 'beta', trusted: false })
  })

  it('serves the answers of the project in view, for a thread and for a draft', () => {
    const state = stateWith()
    state.workspaces.get(10)!.settings = { defaultDriver: 'codex' }
    state.workspaces.get(20)!.settings = { terminalShell: 'den' }

    // The thread's own project, not the profile's first or the host's.
    const thread = viewProps(state, { sessionId: 100, serverUrl: 'ws://x/ws' })
    expect(thread.projectSettingsId).toBe(10)
    expect(thread.projectSettings).toEqual({ defaultDriver: 'codex' })
    // Apart from the host's answers, so the page can tell pinned from inherited.
    expect(thread.hostSettings.defaultDriver).toBe('claude')

    const draft = viewProps(state, { workspaceId: 20, profileId: 2, serverUrl: 'ws://x/ws' })
    expect(draft.projectSettingsId).toBe(20)
    expect(draft.projectSettings).toEqual({ terminalShell: 'den' })
  })

  it('serves the profile that owns the project in view, apart from the project', () => {
    const state = stateWith()
    state.profiles.get(1)!.settings = { defaultDriver: 'codex' }
    state.workspaces.get(10)!.settings = { terminalShell: 'den' }

    const thread = viewProps(state, { sessionId: 100, serverUrl: 'ws://x/ws' })
    expect(thread.profileSettingsId).toBe(1)
    expect(thread.profileSettings).toEqual({ defaultDriver: 'codex' })
    // The three scopes travel apart, so a row can say which one it follows.
    expect(thread.projectSettings).toEqual({ terminalShell: 'den' })
    expect(thread.hostSettings.defaultDriver).toBe('claude')

    // A project in the other profile reports that profile, not this one.
    const other = viewProps(state, { workspaceId: 20, profileId: 2, serverUrl: 'ws://x/ws' })
    expect(other.profileSettingsId).toBe(2)
    expect(other.profileSettings).toEqual({})
  })

  it('names the selected profile when no project is open', () => {
    const state = stateWith()
    state.profiles.get(2)!.settings = { defaultDriver: 'codex' }

    const props = viewProps(state, { profileId: 2, withoutProject: true, serverUrl: 'ws://x/ws' })
    expect(props.projectSettingsId).toBe(0)
    expect(props.profileSettingsId).toBe(2)
    expect(props.profileSettings).toEqual({ defaultDriver: 'codex' })
  })

  it('pins nothing for a project that answers nothing, and names no project without one', () => {
    const props = viewProps(stateWith(), { sessionId: 100, serverUrl: 'ws://x/ws' })
    expect(props.projectSettings).toEqual({})

    const empty = viewProps(emptyState(), { serverUrl: 'ws://x/ws' })
    expect(empty.projectSettingsId).toBe(0)
    expect(empty.projectSettings).toEqual({})
  })

  it('carries no active session when the route names none', () => {
    expect(viewProps(stateWith(), { serverUrl: 'ws://x/ws' }).activeSession).toBeNull()
  })

  it('carries the requested session with its turns', () => {
    const props = viewProps(stateWith(), { sessionId: 100, serverUrl: 'ws://x/ws' })
    const active = props.activeSession as { id: number, state: string, turns: unknown[] }
    expect(active.id).toBe(100)
    expect(active.state).toBe('running')
    expect(active.turns).toHaveLength(1)
  })

  it('carries no active session for an id that does not exist', () => {
    expect(viewProps(stateWith(), { sessionId: 999, serverUrl: 'ws://x/ws' }).activeSession).toBeNull()
  })

  it('is empty, not broken, before anything has been created', () => {
    const props = viewProps(emptyState(), { serverUrl: 'ws://x/ws' })
    expect(props.profiles).toEqual([])
    expect(props.activeProfile).toBe('')
  })
})

describe('tool calls reach the page', () => {
  function propsWithTools(calls: Array<{ callId: string, name: string, ok: boolean | null }>) {
    const state = stateWith()
    state.sessions.get(100)!.turns = [turn({ toolCalls: calls })]
    const props = viewProps(state, { sessionId: 100, serverUrl: 'ws://x/ws' })
    return (props.activeSession as unknown as { turns: Array<{ toolCalls: Array<{ state: string, name: string }> }> }).turns[0].toolCalls
  }

  it('renders three states, not two', () => {
    // A tool still running must not look like one that finished. Collapsing
    // this to a boolean makes a hung command read as a completed one.
    expect(propsWithTools([
      { callId: 'a', name: 'Read', ok: null },
      { callId: 'b', name: 'Bash', ok: true },
      { callId: 'c', name: 'Edit', ok: false },
    ]).map(c => c.state)).toEqual(['running', 'ok', 'failed'])
  })

  it('keeps the order the agent ran them in', () => {
    expect(propsWithTools([
      { callId: 'a', name: 'Glob', ok: true },
      { callId: 'b', name: 'Read', ok: true },
    ]).map(c => c.name)).toEqual(['Glob', 'Read'])
  })

  it('is an empty list for a turn that ran none', () => {
    expect(propsWithTools([])).toEqual([])
  })
})

describe('the revert control', () => {
  function turnsWith(checkpoints: Array<{ id: number, turnId: number, kind: 'turn-start' | 'turn-end' | 'manual' }>) {
    const state = stateWith()
    state.sessions.set(100, session({
      turns: [turn({ id: 1 }), turn({ id: 2 })],
      checkpoints: checkpoints.map(c => ({ ...c, vcsRef: 'abc123', reverted: false })),
    }))
    const props = viewProps(state, { sessionId: 100, serverUrl: 'ws://x/ws' })
    return (props.activeSession as unknown as { turns: Array<{ id: number, checkpointId: number }> }).turns
  }

  it('offers a turn the snapshot taken before it ran', () => {
    // "Undo this turn" means going back to before it, so it is the turn-start
    // checkpoint and never the turn-end one.
    const turns = turnsWith([
      { id: 900, turnId: 1, kind: 'turn-start' },
      { id: 901, turnId: 2, kind: 'turn-start' },
    ])
    expect(turns.map(t => t.checkpointId)).toEqual([900, 901])
  })

  it('ignores an end-of-turn checkpoint', () => {
    // Reverting to turn-end would undo nothing, which is the most confusing
    // possible outcome for a button labelled "revert".
    expect(turnsWith([{ id: 900, turnId: 1, kind: 'turn-end' }])[0].checkpointId).toBe(0)
  })

  it('offers nothing for a turn with no snapshot', () => {
    // A workspace that is not a repository, or a turn from before
    // checkpointing existed. The view hides the button rather than showing a
    // disabled one that never explains itself.
    expect(turnsWith([]).map(t => t.checkpointId)).toEqual([0, 0])
  })
})


it('renders checkboxes for shared metadata and radios for single-assignee trackers', async () => {
  const previousCwd = process.cwd()
  process.chdir(join(import.meta.dir, '../../..'))
  try {
    const path = join(process.cwd(), 'resources/partials/buddy-issue-metadata-editor.stx')
    for (const [tracker, kind, expected] of [
      ['GitHub', 'labels', ['checkbox']],
      ['Forgejo', 'assignees', ['checkbox']],
      ['Azure DevOps', 'labels', ['checkbox']],
      ['Azure DevOps', 'assignees', ['radio', 'radio']],
      ['Linear', 'labels', ['checkbox']],
      ['Linear', 'assignees', ['radio', 'radio']],
    ] as const) {
      const html = await renderHarnessTemplate(path, { textForge: tracker, metadataAction: '/issues/metadata',
        metadataEditor: { kind, options: [{ key: 'sample', name: 'Example', checked: true }], checked: ['sample'] },
      }, { autoShell: false })
      const controls: string[] = []
      new HTMLRewriter().on('input[name=choice]', {
        element(input) { controls.push(input.getAttribute('type') ?? '') },
      }).transform(html)
      expect(controls).toEqual([...expected])
    }
  }
  finally {
    process.chdir(previousCwd)
  }
}, 30_000)

it('skips sidebar section layout for deferred profiles more than one space away', () => {
  const state = emptyState()
  for (let id = 1; id <= 4; id++) {
    state.profiles.set(id, profile({ id, name: `Space ${id}`, position: id, workspaceIds: [id * 10] }))
    state.workspaces.set(id * 10, { id: id * 10, profileId: id, path: `/tmp/ws-${id}`, trusted: true })
    state.sessions.set(id * 100, session({ id: id * 100, workspaceId: id * 10, turns: [] }))
  }
  const props = viewProps(state, { profileId: 1, serverUrl: 'ws://localhost/ws' })
  expect(props.profiles[0]!.sidebar.length).toBeGreaterThan(0)
  expect(props.profiles[1]!.sidebar.length).toBeGreaterThan(0)
  expect(props.profiles[2]!.sidebar).toEqual([])
  expect(props.profiles[3]!.sidebar).toEqual([])
})
