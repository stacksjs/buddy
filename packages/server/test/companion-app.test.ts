import type { CompanionThread, CompanionThreadDetail, CompanionTurn } from '@harness/contract'
import type { NativeNode, NativeScreen, NativeScreenOptions } from '@stacksjs/stx/native/testing'
import { compileNativeBundle } from '@stacksjs/stx/native'
import { mountNativeScreen, status } from '@stacksjs/stx/native/testing'
import { beforeAll, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { applyThreadEvent, hostAddress, pairingLink, threadNotices, threadSections } from '../../../resources/native/harness-client'
import { replyBlocks } from '../../../resources/native/reply-blocks'
import { questionAnswers } from '../../../resources/native/thread-rows'

const root = resolve(import.meta.dir, '../../..')
const code: Record<string, string> = {}
beforeAll(async () => {
  for (const name of ['Threads', 'Pair', 'NewThread', 'Thread', 'Settings'])
    code[name] = (await compileNativeBundle({ root, screens: { [name]: resolve(root, `resources/native/mobile/${name}.stx`) }, initialScreen: name, minify: true })).code
}, 60_000)

const url = 'http://192.168.1.20:3000'
const studio = { id: 'studio', name: 'Studio', url }
const paired = { snapshots: { 'harness-hosts': { active: 'studio', hosts: [studio] } }, secureStorage: { 'harness.token.studio': 'phone-token' } }
const details = { id: 'studio', name: 'Studio', profiles: [{ id: 1, name: 'Work' }], projects: [{ id: 5, profileId: 1, name: 'tides', trusted: true }, { id: 6, profileId: 1, name: 'kelp', trusted: false }] }
const thread = (extra: Partial<CompanionThread> = {}): CompanionThread => ({ id: 7, title: 'Fix the gauge', projectId: 5, project: 'tides', agent: 'Claude Code', shelf: 'active', working: false, at: Date.now() - 5 * 60_000, ...extra })
const detail = (extra: Partial<CompanionThreadDetail> = {}): CompanionThreadDetail => ({ ...thread(), approvals: [], questions: [], queue: [], queueHeld: false, ...extra })
const turn = (id: number, extra: Partial<CompanionTurn> = {}): CompanionTurn => ({ id, status: 'complete', prompt: `Prompt ${id}`, attachments: [], added: [], response: '', tools: [], earlierTools: 0, ...extra })

const posted: Array<{ path: string, body: any }> = []
function open(name: string, options: NativeScreenOptions = {}): NativeScreen {
  posted.length = 0
  const { api, ...rest } = options
  return mountNativeScreen(code[name]!, name, {
    capabilities: ['storage', 'secureStorage', 'eventStream', 'haptics', 'clipboard', 'dialogs', 'notifications', 'qrScanner'],
    apiBase: `${url}/companion`, reducedMotion: true, native: () => undefined, dialog: { confirm: async () => true }, ...paired, ...rest,
    api: (path, init) => {
      if (init.body) posted.push({ path, body: JSON.parse(init.body) })
      return api?.(path, init) ?? (path === '' ? details : path === '/commands' ? { ok: true } : undefined)
    },
  })
}
const has = (screen: NativeScreen, text: string) => screen.texts().some(value => value.includes(text))
const labelled = (screen: NativeScreen, label: string): NativeNode => screen.find(node => String(node.props.accessibilityLabel ?? '').startsWith(label))!
const words = (node: NativeNode | string): string => typeof node === 'string' ? node : node.props.text ?? node.children.map(words).join('')
const button = (screen: NativeScreen, text: string): NativeNode => screen.find(node => node.props.accessibilityRole === 'button' && words(node) === text)!
const tell = (screen: NativeScreen, event: { type: string }) => screen.streams.at(-1)!.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)

describe('pairing', () => {
  test('a new phone is asked to pair, and pairs with a scanned link', async () => {
    const list = open('Threads', { snapshots: {}, secureStorage: {} })
    await list.waitFor(() => !!list.byTestID('pair'), 'the welcome')
    list.press(list.byTestID('pair')!)
    expect(list.opened).toEqual(['/pair'])

    const screen = open('Pair', {
      snapshots: {}, secureStorage: {},
      native: (module, method) => method === 'scan' ? { value: `${url}/pair#code=ABCD-1234&environment=studio` } : undefined,
      api: path => path === '/pair' ? { token: 'fresh-token', host: { id: 'studio', name: 'Studio' } } : undefined,
    })
    await screen.settle()
    screen.press(screen.byTestID('scan')!)
    await screen.waitFor(() => screen.moves.length > 0, 'the way back')
    expect(posted).toEqual([{ path: '/pair', body: { code: 'ABCD-1234', name: 'iPhone', environment: 'studio' } }])
    expect(screen.secureStorage['harness.token.studio']).toBe('fresh-token')
    expect(screen.snapshots['harness-hosts']).toEqual({ active: 'studio', hosts: [studio] })
  })

  test('a wrong code says so and stays', async () => {
    const screen = open('Pair', { snapshots: {}, secureStorage: {}, api: () => status(401, { error: 'That code is not valid.' }) })
    await screen.settle()
    screen.type(screen.byTestID('address')!, '192.168.1.20:3000')
    screen.type(screen.byTestID('code')!, 'nope')
    screen.press(screen.byTestID('submit')!)
    await screen.waitFor(() => has(screen, 'That code is not valid.'), 'the refusal')
    expect(screen.moves).toEqual([])
  })

  test('addresses nearby go without encryption, others with it', () => {
    expect(['192.168.1.20:3000', 'studio.local:3000', 'studio:3000', '100.64.0.1:3000', 'harness.example.com', 'http://box.example.com/', 'not an address', 'ftp://x'].map(hostAddress))
      .toEqual(['http://192.168.1.20:3000', 'http://studio.local:3000', 'http://studio:3000', 'https://100.64.0.1:3000', 'https://harness.example.com', 'http://box.example.com', null, null])
    expect(pairingLink('https://example.com/pair#code=A%2BB&environment=x')).toEqual({ url: 'https://example.com', code: 'A+B', environment: 'x' })
    expect(['https://example.com/pair', 'https://user:pass@example.com/pair#code=A', 'harness'].map(pairingLink)).toEqual([null, null, null])
  })
})

describe('the thread list', () => {
  test('shows live threads, waiting ones first, and opens one', async () => {
    const screen = open('Threads')
    await screen.waitFor(() => screen.streams.length === 1, 'the stream')
    expect(screen.headers.map(headers => new Headers(headers).get('authorization'))).toEqual(screen.headers.map(() => 'Bearer phone-token'))
    tell(screen, { type: 'threads', threads: [thread(), thread({ id: 8, title: 'Ask first', needs: 'approval' })] } as never)
    await screen.waitFor(() => has(screen, 'Ask first'), 'the threads')
    expect(has(screen, 'Waiting for you')).toBe(true)
    expect(has(screen, 'tides · Claude Code · 5m')).toBe(true)
    screen.type(screen.byTestID('search')!, 'gauge')
    await screen.waitFor(() => !has(screen, 'Ask first'), 'the search')
    screen.press(labelled(screen, 'Fix the gauge'))
    expect(screen.opened).toEqual(['/threads/7'])
  })

  test('says why nothing shows, and closes its stream in the background', async () => {
    const down = open('Threads', { offline: () => true })
    await down.waitFor(() => has(down, 'Your computer could not be reached.'), 'the problem')
    const screen = open('Threads')
    await screen.waitFor(() => screen.streams.length === 1, 'the stream')
    screen.background()
    await screen.waitFor(() => !screen.streams[0]!.open, 'the close')
    screen.resume()
    await screen.waitFor(() => screen.streams.length === 2 && screen.streams[1]!.open, 'the new stream')
  })

  test('sections and notices follow what a thread needs', () => {
    const sections = threadSections([thread(), thread({ id: 8, needs: 'input' }), thread({ id: 9, shelf: 'pinned' }), thread({ id: 10, shelf: 'settled', needs: 'failed' })])
    expect(sections.map(section => [section.title, section.threads[0]!.id])).toEqual([['Waiting for you', 8], ['Pinned', 9], ['Threads', 7], ['Settled', 10]])
    const notices = threadNotices(
      [thread({ working: true }), thread({ id: 8, needs: 'approval' }), thread({ id: 9, working: true })],
      [thread(), thread({ id: 8, needs: 'approval' }), thread({ id: 9, needs: 'input' }), thread({ id: 10 }), thread({ id: 11, shelf: 'snoozed', needs: 'failed' })],
    )
    expect(notices.map(notice => [notice.thread.id, notice.body])).toEqual([[7, 'Finished.'], [9, 'Has a question for you.']])
  })
})

describe('a thread', () => {
  const opened = async (extra: Partial<CompanionThreadDetail> = {}, turns = [turn(1, { response: 'All **good**.' })], options: NativeScreenOptions = {}) => {
    const screen = open('Thread', { params: { id: '7' }, ...options })
    await screen.waitFor(() => screen.streams.length === 1, 'the stream')
    expect(screen.streams[0]!.path).toContain('profile=1&thread=7')
    tell(screen, { type: 'thread', thread: detail(extra), turns, earlier: false, reset: true } as never)
    await screen.waitFor(() => has(screen, 'Prompt 1'), 'the thread')
    return screen
  }

  test('streams a reply, sends the next message, and queues while working', async () => {
    const screen = await opened()
    expect(has(screen, 'All good.')).toBe(true)
    screen.type(screen.byTestID('composer')!, 'And the wind?')
    await screen.settle()
    screen.press(screen.byTestID('send')!)
    await screen.waitFor(() => posted.length === 1, 'the message')
    expect(posted[0]!.body.command).toEqual({ type: 'session.turn.start', sessionId: 7, text: 'And the wind?' })

    tell(screen, { type: 'thread', thread: detail({ working: true }), turns: [turn(2, { status: 'running', prompt: 'And the wind?' })], earlier: false, reset: false } as never)
    await screen.waitFor(() => !!screen.byTestID('stop'), 'the stop button')
    tell(screen, { type: 'text', threadId: 7, turnId: 2, from: 0, text: 'North ' } as never)
    tell(screen, { type: 'text', threadId: 7, turnId: 2, from: 6, text: 'west.' } as never)
    await screen.waitFor(() => has(screen, 'North west.'), 'the reply')
    screen.press(screen.byTestID('stop')!)
    await screen.waitFor(() => posted.length === 2, 'the stop')
    expect(posted[1]!.body.command.type).toBe('session.turn.interrupt')
    screen.type(screen.byTestID('composer')!, 'Then rain')
    await screen.waitFor(() => !!screen.byTestID('send'), 'the send button')
    screen.press(screen.byTestID('send')!)
    await screen.waitFor(() => posted.length === 3, 'the queued message')
    expect(posted[2]!.body.command).toEqual({ type: 'session.queue.add', sessionId: 7, text: 'Then rain' })
  })

  test('a gap in a reply starts a fresh stream', async () => {
    const screen = await opened()
    tell(screen, { type: 'text', threadId: 7, turnId: 1, from: 500, text: 'lost' } as never)
    await screen.waitFor(() => screen.streams.length === 2, 'the fresh stream')
    expect(screen.streams[0]!.open).toBe(false)
  })

  test('a message that could not be sent comes back', async () => {
    const screen = await opened({}, undefined, { api: path => path === '/commands' ? status(422, { error: 'The agent is signed out.' }) : undefined })
    screen.type(screen.byTestID('composer')!, 'Hello')
    await screen.settle()
    screen.press(screen.byTestID('send')!)
    await screen.waitFor(() => has(screen, 'The agent is signed out.'), 'the reason')
    expect(screen.byTestID('composer')!.props.value).toBe('Hello')
  })

  test('approvals and questions are answered from their cards', async () => {
    const choices = [{ label: 'Allow', decision: 'allowed', scope: 'once', choiceId: 'yes' }, { label: 'Deny', decision: 'denied', scope: 'once' }] as never
    const screen = await opened({ needs: 'approval', working: true, approvals: [{ id: 3, tool: 'Bash', detail: 'rm -r old', choices, feedback: true }] })
    expect(has(screen, 'Allow Bash?')).toBe(true)
    expect(has(screen, 'rm -r old')).toBe(true)
    screen.press(button(screen, 'Allow'))
    await screen.waitFor(() => posted.length === 1, 'the approval')
    expect(posted[0]!.body.command).toEqual({ type: 'session.approval.respond', sessionId: 7, approvalId: 3, decision: 'allowed', scope: 'once', choiceId: 'yes' })
    await screen.settle()
    screen.type(labelled(screen, 'Tell the agent'), 'Keep it')
    await screen.settle()
    screen.press(button(screen, 'Deny'))
    await screen.waitFor(() => posted.length === 2, 'the refusal')
    expect(posted[1]!.body.command).toEqual({ type: 'session.approval.respond', sessionId: 7, approvalId: 3, decision: 'denied', scope: 'once', feedback: 'Keep it' })

    const questions = [{ requestId: 'ask', questions: [
      { id: 'where', question: 'Which dock?', kind: 'choice' as const, options: [{ value: 'n', label: 'North' }, { value: 's', label: 'South' }] },
      { id: 'why', question: 'Why?', kind: 'text' as const, options: [] },
    ] }]
    tell(screen, { type: 'thread', thread: detail({ needs: 'input', working: true, questions }), turns: [], earlier: false, reset: false } as never)
    await screen.waitFor(() => has(screen, 'Which dock?'), 'the question')
    screen.press(labelled(screen, 'South'))
    await screen.settle()
    screen.press(button(screen, 'Answer'))
    await screen.waitFor(() => has(screen, 'Answer "Why?" first.'), 'what is missing')
    screen.type(screen.find(node => node.type === 'TextInput' && node.props.accessibilityLabel === 'Why?')!, 'Tide')
    await screen.settle()
    screen.press(button(screen, 'Answer'))
    await screen.waitFor(() => posted.length === 3, 'the answer')
    expect(posted[2]!.body.command).toEqual({ type: 'session.input.respond', sessionId: 7, requestId: 'ask', answers: [{ questionId: 'where', values: ['s'] }, { questionId: 'why', values: ['Tide'] }] })
  })

  test('steps open on a tap, and the menu archives', async () => {
    const screen = await opened({}, [turn(1, { response: 'Done', tools: [{ id: 'a', name: 'Bash', detail: 'ls docks', ok: true }, { id: 'b', name: 'Edit', ok: false }] })])
    expect(has(screen, '2 steps, 1 failed')).toBe(true)
    expect(has(screen, 'ls docks')).toBe(false)
    screen.press(labelled(screen, '2 steps'))
    await screen.waitFor(() => has(screen, 'ls docks'), 'the steps')
    screen.tapBar('archive')
    await screen.waitFor(() => screen.moves.length === 1, 'the way back')
    expect(posted[0]!.body.command).toEqual({ type: 'session.organize', sessionId: 7, action: 'archive' })
  })
})

describe('starting and settings', () => {
  test('a new thread starts in a trusted project with the chosen agent', async () => {
    const agents = [{ key: 'claude::', label: 'Claude Code', driverKind: 'claude' }, { key: 'codex:4:big', label: 'Codex · Work · big', driverKind: 'codex', providerInstanceId: 4, model: 'big' }]
    const screen = open('NewThread', { cover: true, api: path => path.startsWith('/agents') ? { agents } : path === '/commands' ? { ok: true, threadId: 31 } : undefined })
    // Nothing can start until the computer has said what it offers, and the button shows that.
    expect(screen.byTestID('create')!).toMatchObject({ props: { disabled: true }, style: { opacity: 0.4 } })
    await screen.waitFor(() => has(screen, 'Codex · Work · big'), 'the agents')
    expect(screen.byTestID('create')!).toMatchObject({ props: { disabled: false }, style: { opacity: 1 } })
    expect(labelled(screen, 'kelp').props.disabled).toBe(true)
    screen.press(labelled(screen, 'Codex'))
    screen.type(screen.byTestID('message')!, 'Count the boats')
    await screen.settle()
    screen.press(screen.byTestID('create')!)
    await screen.waitFor(() => screen.opened.length > 0, 'the thread')
    expect(posted.map(entry => entry.body.command)).toEqual([
      { type: 'session.create', workspaceId: 5, driverKind: 'codex', providerInstanceId: 4, model: 'big' },
      { type: 'session.turn.start', sessionId: 31, text: 'Count the boats' },
    ])
    expect(screen.opened).toEqual(['/threads/31'])
  })

  test('removing a computer forgets its token', async () => {
    const screen = open('Settings')
    await screen.waitFor(() => has(screen, 'Studio'), 'the computer')
    screen.press(labelled(screen, 'Remove Studio'))
    await screen.waitFor(() => screen.secureStorage['harness.token.studio'] === undefined, 'the token')
    await screen.waitFor(() => !has(screen, 'Studio'), 'the removal')
  })
})

describe('replies', () => {
  test('Markdown becomes rows', () => {
    const blocks = replyBlocks('# Tides\n\nThe **high** one is `4.2 m`, see [chart](https://x.test/a_b) or [file](src/a.ts).\nNext line\n\n- one\n  more\n  - [x] two\n1. three\n\n> quoted\n\n```ts\nconst a = 1\n  b()\n```\n---\n| A | Bee |\n|---|:-:|\n| 1 | `2` |\n\n```\nstill writing')
    expect(blocks.map(({ kind, text, marker, depth, language }) => ({ kind, text, ...(marker && { marker, depth }), ...(language && { language }) }))).toEqual([
      { kind: 'heading', text: 'Tides' },
      { kind: 'text', text: 'The high one is 4.2 m, see chart or file.\nNext line' },
      { kind: 'item', text: 'one\nmore', marker: '•', depth: 0 },
      { kind: 'item', text: 'two', marker: '☑', depth: 1 },
      { kind: 'item', text: 'three', marker: '1.', depth: 0 },
      { kind: 'quote', text: 'quoted' },
      { kind: 'code', text: 'const a = 1\n  b()', language: 'ts' },
      { kind: 'rule', text: '' },
      { kind: 'code', text: 'A  Bee\n1  2' },
      { kind: 'code', text: 'still writing' },
    ])
    expect(blocks[1]!.spans).toEqual([
      { text: 'The ' }, { text: 'high', fontWeight: '600' }, { text: ' one is ' }, { text: '4.2 m', fontFamily: 'monospace' }, { text: ', see ' },
      { text: 'chart', href: 'https://x.test/a_b' }, { text: ' or ' }, { text: 'file' }, { text: '.\nNext line' },
    ])
  })

  test('marks that are not styles stay as written', () => {
    const text = (source: string) => replyBlocks(source).map(block => block.text).join('|')
    expect(text('snake_case_name and 2 * 3 * 4')).toBe('snake_case_name and 2 * 3 * 4')
    expect(text('\\*not bold\\* and \\_this\\_')).toBe('*not bold* and _this_')
    expect(text('an **unfinished')).toBe('an **unfinished')
    const long = '*'.repeat(5000) + ' _'.repeat(5000)
    const started = performance.now()
    replyBlocks(long)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  test('older pages survive a fresh copy, but not a rewind', () => {
    const held = [turn(1), turn(2), turn(3)]
    const event = (turns: CompanionTurn[], earlier: boolean) => ({ type: 'thread' as const, thread: detail(), turns, earlier, reset: true })
    expect(applyThreadEvent(held, event([turn(2), turn(3), turn(4)], true))!.map(entry => entry.id)).toEqual([1, 2, 3, 4])
    expect(applyThreadEvent(held, event([turn(1)], false))!.map(entry => entry.id)).toEqual([1])
  })

  test('numbers and optional questions are checked before sending', () => {
    const request = { requestId: 'r', questions: [{ id: 'n', question: 'How many?', kind: 'integer' as const, options: [] }, { id: 'o', question: 'Note?', kind: 'text' as const, options: [], optional: true }] }
    expect(questionAnswers(request, { n: ['2.5'] })).toEqual({ missing: 'Enter a whole number for "How many?".' })
    expect(questionAnswers(request, { n: [' 2 '] })).toEqual({ answers: [{ questionId: 'n', values: ['2'] }] })
  })
})
