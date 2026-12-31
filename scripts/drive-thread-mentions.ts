import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { ProviderEvent } from '../packages/drivers/src/types'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const root = mkdtempSync(join(tmpdir(), 'harness-thread-mentions-'))
const databasePath = join(root, 'fixture.sqlite')
const projectPath = join(root, 'Release project')
const otherPath = join(root, 'Other profile')
const untrustedPath = join(root, 'Untrusted project')
for (const folder of [projectPath, otherPath, untrustedPath]) mkdirSync(folder)
writeFileSync(join(projectPath, 'Build checklist.md'), 'Workspace file to match the same query.\n')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const received: string[] = []
const sourceReply = 'The build needs a signed manifest before rollout.'
const foreignReply = 'Only the other profile has this fixture answer.'
const revokedReply = 'This fixture answer belongs to the former trusted project.'
const startHost = () => serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'codex',
  async probe() { return { status: 'ready', models: [{ id: 'fixture', name: 'Fixture', isDefault: true, reasoningEfforts: [], speedTiers: [] }],
    commands: [{ prefix: '$', name: 'release-notes', description: 'Draft release notes from merged work' }] } },
  async create() {
    return {
      async *startTurn({ text }): AsyncIterable<ProviderEvent> {
        received.push(text)
        const reply = text === 'Build notes' ? sourceReply : text === 'Build notes from the other profile' ? foreignReply
          : text === 'Build notes from the revoked project' ? revokedReply : 'Reviewed thread context.'
        yield { type: 'assistant-delta', text: reply }
        yield { type: 'turn-complete', finalResponse: reply, tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {},
      async interrupt() {},
      async stop() {},
      availableCommands: () => [{ prefix: '/', name: 'review', description: 'Check the current changes', argumentHint: '<branch>' }],
    }
  },
}) })
let host = await startHost()
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

try {
  const at = 1770000000000
  const seed = async (key: string, command: Command) => {
    const id = 'mention-fixture-' + key
    await host.engine.dispatch({ id, at, command })
    return derivedId(id)
  }
  const profile = await seed('profile', { type: 'profile.create', name: 'Release team' })
  const foreignProfile = await seed('other-profile', { type: 'profile.create', name: 'Other team' })
  const workspace = await seed('workspace', { type: 'workspace.add', profileId: profile, path: projectPath })
  const foreignWorkspace = await seed('other-workspace', { type: 'workspace.add', profileId: foreignProfile, path: otherPath })
  const untrusted = await seed('untrusted', { type: 'workspace.add', profileId: profile, path: untrustedPath })
  await seed('trust', { type: 'workspace.trust', workspaceId: workspace, trusted: true })
  await seed('trust-other', { type: 'workspace.trust', workspaceId: foreignWorkspace, trusted: true })
  await seed('trust-before-revoke', { type: 'workspace.trust', workspaceId: untrusted, trusted: true })
  const source = await seed('source', { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
  const destination = await seed('destination', { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
  const foreign = await seed('foreign', { type: 'session.create', workspaceId: foreignWorkspace, driverKind: 'codex' })
  const hidden = await seed('hidden', { type: 'session.create', workspaceId: untrusted, driverKind: 'codex' })
  for (const [id, text] of [[source, 'Build notes'], [destination, 'Build request'], [foreign, 'Build notes from the other profile'], [hidden, 'Build notes from the revoked project']] as const) {
    await seed('turn-' + id, { type: 'session.turn.start', sessionId: id, text })
    await host.runtime.runTurn(id, host.engine.current.sessions.get(id)!.turns.at(-1)!.id, text)
  }
  await seed('revoke', { type: 'workspace.trust', workspaceId: untrusted, trusted: false })

  const base = 'http://127.0.0.1:' + host.server.port
  // Compile the view before timing browser navigation, as in drive-page.ts.
  const warmup = await host.server.fetch(new Request(base + '/s/' + destination))
  assert.equal(warmup.ok, true)
  await warmup.body?.cancel()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' })
  await page.clock.setFixedTime(at)
  page.setDefaultTimeout(30000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(base + '/s/' + destination)
  const editor = page.getByRole('textbox', { name: 'Message', exact: true })
  const menu = page.getByRole('listbox', { name: 'Files and threads' })
  const conversation = page.getByRole('region', { name: 'Conversation' })
  const linked = `[Build notes](/s/${source})`
  const commands = page.getByRole('listbox', { name: 'Commands' })
  await editor.fill('/')
  await commands.getByRole('option', { name: /\/review <branch>/ }).waitFor()
  assert.deepEqual(await commands.getByRole('option').evaluateAll(rows => rows.map(row => row.children[1]!.textContent)), ['/clear', '/compact', '/review <branch>', '/secret'])
  if (output) await page.screenshot({ path: join(output, 'command-picker-desktop.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 390, height: 844 })
  if (output) await page.screenshot({ path: join(output, 'command-picker-phone.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await editor.pressSequentially('rev')
  await editor.press('Enter')
  assert.equal(await editor.inputValue(), '/review ')
  await editor.fill('Use $rel')
  await page.getByRole('listbox', { name: 'Skills' }).getByRole('option', { name: /release-notes/ }).click()
  assert.equal(await editor.inputValue(), 'Use $release-notes ')
  await editor.fill('Review @Build')
  await menu.getByRole('option', { name: /Build notes/ }).waitFor()
  await menu.getByRole('option', { name: /Build checklist/ }).waitFor()
  assert.equal(await menu.getByRole('option').count(), 2)
  assert.equal(await menu.getByRole('option', { name: /Build request|other profile/ }).count(), 0)
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    const bounds = await menu.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height)
    if (output) await page.screenshot({ path: join(output, `file-and-thread-picker-${width}x${height}.png`), animations: 'disabled' })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await editor.press('ArrowDown')
  assert.equal(await menu.getByRole('option', { name: /Build checklist/ }).getAttribute('aria-selected'), 'true')
  await editor.press('ArrowUp')
  await editor.press('Enter')
  assert.equal(await editor.inputValue(), 'Review ' + linked + ' ')

  await page.reload()
  await page.waitForFunction(expected => document.querySelector<HTMLTextAreaElement>('textarea[data-prompt]')?.value === expected, 'Review ' + linked + ' ')
  const prompt = 'Review ' + linked + ` and [different profile](/s/${foreign}). Untrusted [link](/s/${hidden}).`
  await editor.fill(prompt)
  await page.locator('[data-composer][data-session-online="true"] [data-send]:enabled').click()
  const sentLink = conversation.getByRole('link', { name: 'Build notes', exact: true })
  await sentLink.waitFor()
  await conversation.locator('[data-turn]').last().getByText('Reviewed thread context.', { exact: true }).waitFor()
  const submitted = received.at(-1)!
  assert.ok(submitted.startsWith(prompt + '\n\n<referenced_threads>'))
  assert.ok(submitted.includes(sourceReply))
  assert.ok(!submitted.includes(foreignReply))
  assert.ok(!submitted.includes(revokedReply))
  assert.equal(JSON.parse(submitted.split('\n').at(-2)!).length, 1)
  await page.reload()
  await sentLink.waitFor()
  if (output) await page.screenshot({ path: join(output, 'sent-thread-link-desktop.png'), animations: 'disabled' })
  await editor.focus()
  await editor.press('ArrowUp')
  assert.equal(await editor.inputValue(), prompt)
  await sentLink.click()
  await page.waitForURL(base + '/s/' + source)
  await conversation.getByText(sourceReply, { exact: true }).waitFor()

  const scope = await page.evaluate(({ profile, foreignProfile, destination }) => Promise.all([profile, foreignProfile].map(async id =>
    (await fetch(`/threads/search?mode=mention&q=build&session=${destination}&profile=${id}`)).json()
  )), { profile, foreignProfile, destination })
  assert.deepEqual(scope.map(({ results }) => results.map((row: { id: number }) => row.id)), [[source], []])

  const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, colorScheme, hasTouch: true, reducedMotion: 'reduce' })
  await phone.goto(base + '/?profile=' + profile + '&project=none')
  const phoneEditor = phone.getByRole('textbox', { name: 'Message', exact: true })
  await phoneEditor.fill('@Build')
  const phoneThread = phone.getByRole('listbox', { name: 'Threads', exact: true }).getByRole('option', { name: /Build notes/ })
  await phoneThread.waitFor()
  const bounds = await phoneThread.boundingBox()
  assert.ok(bounds && bounds.height >= 44 && bounds.x >= 0 && bounds.x + bounds.width <= 360)
  if (output) await phone.screenshot({ path: join(output, 'projectless-thread-picker-phone.png'), animations: 'disabled' })
  await phoneThread.tap()
  assert.equal(await phoneEditor.inputValue(), linked + ' ')

  const searchExamples = [
    { key: 'accent', text: 'École fermée à Lyon', query: 'fermée ec', highlights: ['Éc', 'fermée'] },
    { key: 'apostrophe', text: '部署 John’s service after migration', query: "部署 John's", highlights: ['部署', 'John’s'] },
  ]
  for (const example of searchExamples) {
    await seed(example.key, { type: 'session.turn.start', sessionId: source, text: example.text })
    await host.runtime.runTurn(source, host.engine.current.sessions.get(source)!.turns.at(-1)!.id, example.text)
  }
  await page.goto(base + '/s/' + destination)
  const search = page.getByRole('dialog', { name: 'Search threads' })
  const query = search.getByRole('combobox')
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    await page.keyboard.press('Control+k')
    await query.waitFor()
    const position = await query.boundingBox()
    assert.ok(position && position.x >= 0 && position.x + position.width <= width)
    for (const example of searchExamples) {
      await query.fill(example.query)
      const hit = search.getByRole('option').filter({ hasText: example.text })
      await hit.waitFor()
      assert.equal(await hit.count(), 1)
      assert.equal(await hit.getByText('You:', { exact: true }).isVisible(), true)
      assert.deepEqual(await hit.locator('mark').allTextContents(), example.highlights)
      assert.equal((await query.boundingBox())?.y, position.y)
      if (output) await page.screenshot({ path: join(output, `thread-search-${example.key}-${width}x${height}.png`), animations: 'disabled' })
    }
    await query.press('Escape')
    await search.waitFor({ state: 'hidden' })
  }
  const titleMatch = await seed('signed-manifest', { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
  await seed('signed-manifest-title', { type: 'session.organize', sessionId: titleMatch, action: 'rename', title: 'Signed manifest checklist' })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.keyboard.press('Control+k')
  await query.fill('signed manifest')
  const threadGroup = search.getByRole('group', { name: 'Threads', exact: true })
  const messageGroup = search.getByRole('group', { name: 'In messages', exact: true })
  const titleHit = threadGroup.getByRole('option', { name: /Signed manifest checklist/ })
  const agentHit = messageGroup.getByRole('option').filter({ hasText: sourceReply })
  await agentHit.waitFor()
  assert.equal(await titleHit.getAttribute('aria-selected'), 'true')
  assert.equal(await agentHit.getByText('Agent:', { exact: true }).isVisible(), true)
  await query.press('ArrowDown')
  assert.equal(await agentHit.getAttribute('aria-selected'), 'true')
  assert.equal(await query.getAttribute('aria-activedescendant'), 'thread-search-result-' + source)
  await query.press('ArrowUp')
  assert.equal(await titleHit.getAttribute('aria-selected'), 'true')
  assert.deepEqual(await agentHit.locator('mark').allTextContents(), ['signed', 'manifest'])
  for (const [width, height] of [[1440, 900], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    if (output) await page.screenshot({ path: join(output, `thread-search-groups-${width}x${height}.png`), animations: 'disabled' })
  }
  await query.press('Escape')
  await search.waitFor({ state: 'hidden' })

  await page.keyboard.press('Control+k')
  await query.fill(searchExamples[1]!.query)
  await search.getByRole('option').filter({ hasText: searchExamples[1]!.text }).waitFor()
  await query.press('Enter')
  await page.waitForURL(url => url.pathname === '/s/' + source && url.hash.startsWith('#turn-'))
  assert.equal(await page.locator('main').getByText(searchExamples[1]!.text, { exact: true }).first().isVisible(), true)

  for (let index = 0; index < 24; index++) {
    const sessionId = await seed(`crowded-${index}`, { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
    await seed(`crowded-title-${index}`, { type: 'session.organize', sessionId, action: 'rename', title: `Crowded search ${index + 1}` })
  }
  await page.setViewportSize({ width: 390, height: 520 })
  await page.keyboard.press('Control+k')
  await query.fill('Crowded search')
  const results = search.getByRole('listbox')
  const last = results.getByRole('option').last()
  await results.getByRole('option').nth(19).waitFor()
  assert.equal(await results.getByRole('option').count(), 20)
  assert.equal(await results.evaluate(list => list.scrollHeight > list.clientHeight), true)
  const position = await query.boundingBox()
  await query.press('ArrowUp')
  await page.waitForFunction(() => {
    const list = document.querySelector('[data-thread-search-list]')
    return Boolean(list && list.scrollTop > 0)
  })
  assert.equal(await last.getAttribute('aria-selected'), 'true')
  assert.equal((await query.boundingBox())?.y, position?.y)
  if (output) await page.screenshot({ path: join(output, 'thread-search-scroll-390x520.png'), animations: 'disabled' })

  const pickedId = Number((await last.getAttribute('id'))?.replace('thread-search-result-', ''))
  assert.ok(pickedId)
  await query.press('Enter')
  await page.waitForURL(base + '/s/' + pickedId)
  const otherClient = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme })
  try {
    await otherClient.goto(base + '/s/' + destination)
    await otherClient.keyboard.press('Control+k')
    const palette = otherClient.getByRole('dialog', { name: 'Search threads' })
    await palette.getByRole('combobox').fill('Crowded search')
    const first = palette.getByRole('option').first()
    await first.waitFor()
    assert.equal(await first.getAttribute('id'), 'thread-search-result-' + pickedId)
    if (output) await otherClient.screenshot({ path: join(output, 'thread-search-prior-pick.png'), animations: 'disabled' })
  }
  finally { await otherClient.close() }
  const rejected = await page.request.post(base + '/threads/open', {
    headers: { origin: base },
    data: { profileId: foreignProfile, sessionId: pickedId, query: 'Crowded search' },
  })
  assert.equal(rejected.status(), 404)
  const crossSite = await page.request.post(base + '/threads/open', {
    headers: { origin: 'https://fixture.invalid' },
    data: { profileId: profile, sessionId: pickedId, query: 'Crowded search' },
  })
  assert.equal(crossSite.status(), 403)

  const qualityResultIds: string[] = []
  for (const [key, title] of [['quarry-exact', 'Quarry'], ['quarry-word', 'Audit Quarry'], ['quarry-prefix', 'Quarrying notes']]) {
    const sessionId = await seed(key, { type: 'session.create', workspaceId: workspace, driverKind: 'codex' })
    await seed(key + '-title', { type: 'session.organize', sessionId, action: 'rename', title })
    qualityResultIds.push('thread-search-result-' + sessionId)
  }
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await page.keyboard.press('Control+k')
    await query.fill('Quarry')
    const matches = search.getByRole('option')
    await matches.nth(2).waitFor()
    assert.deepEqual(await matches.locator('mark').allTextContents(), ['Quarry', 'Quarry', 'Quarry'])
    assert.deepEqual(await matches.evaluateAll(items => items.map(item => item.id)), qualityResultIds)
    if (output) await page.screenshot({ path: join(output, `thread-search-match-quality-${width}x${height}.png`), animations: 'disabled' })
    await query.fill('quaryr')
    await search.locator('#' + qualityResultIds[0]).waitFor()
    await query.press('Escape')
    await search.waitFor({ state: 'hidden' })
  }
  const rankingPath = join(root, 'Search ranking project')
  mkdirSync(rankingPath)
  const rankingProfile = await seed('ranking-profile', { type: 'profile.create', name: 'Search ranking fixture' })
  const rankingWorkspace = await seed('ranking-workspace', { type: 'workspace.add', profileId: rankingProfile, path: rankingPath })
  await seed('ranking-trust', { type: 'workspace.trust', workspaceId: rankingWorkspace, trusted: true })
  const stronger = await seed('ranking-stronger', { type: 'session.create', workspaceId: rankingWorkspace, driverKind: 'codex' })
  const weaker = await seed('ranking-weaker', { type: 'session.create', workspaceId: rankingWorkspace, driverKind: 'codex' })
  await seed('ranking-stronger-title', { type: 'session.organize', sessionId: stronger, action: 'rename', title: 'Build notes' })
  await seed('ranking-weaker-title', { type: 'session.organize', sessionId: weaker, action: 'rename', title: 'Build request' })
  let wholeWordTurn = 0
  for (const [id, key, text] of [
    [stronger, 'rust-whole', 'Investigate Rust performance'],
    [stronger, 'rust-later', 'We trust the measurements'],
    [weaker, 'rust-substring', 'We trust the build'],
  ] as const) {
    await seed(key, { type: 'session.turn.start', sessionId: id, text })
    const turnId = host.engine.current.sessions.get(id)!.turns.at(-1)!.id
    if (key === 'rust-whole') wholeWordTurn = turnId
    await host.runtime.runTurn(id, turnId, text)
  }
  assert.ok(wholeWordTurn)
  await page.goto(base + '/s/' + weaker)
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await page.keyboard.press('Control+k')
  await query.fill('rust')
  const rustResults = search.getByRole('group', { name: 'In messages' }).getByRole('option')
  await rustResults.nth(1).waitFor()
  assert.equal(await rustResults.count(), 2)
  assert.ok((await rustResults.nth(0).innerText()).includes('Investigate Rust performance'))
  assert.ok((await rustResults.nth(1).innerText()).includes('We trust the build'))
  assert.deepEqual(await rustResults.locator('mark').allTextContents(), ['Rust', 'rust'])
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
    await page.setViewportSize({ width, height })
    if (output) await page.screenshot({ path: join(output, `message-search-ranking-${width}x${height}.png`), animations: 'disabled' })
  }
  await query.press('Enter')
  await page.waitForURL(base + '/s/' + stronger + '#turn-' + wholeWordTurn)
  assert.equal(await page.locator('#turn-' + wholeWordTurn).getByText('Investigate Rust performance', { exact: true }).isVisible(), true)
  host.stop()
  host = await startHost()
  const restartedBase = 'http://127.0.0.1:' + host.server.port
  const afterRestart = await page.request.get(restartedBase + '/threads/search?' + new URLSearchParams({
    profile: String(profile), q: 'Crowded search',
  }))
  assert.equal(afterRestart.status(), 200)
  assert.equal((await afterRestart.json()).results[0]?.id, pickedId)
  const messageQuery = new URLSearchParams({ profile: String(rankingProfile), mode: 'palette', q: 'rust' })
  const rankedAfterRestart = await page.request.get(restartedBase + '/threads/search?' + messageQuery)
  assert.equal(rankedAfterRestart.status(), 200)
  assert.equal((await rankedAfterRestart.json()).results[0]?.turnId, wholeWordTurn)
  assert.deepEqual(errors, [])
  console.log(`THREAD MENTIONS PASS ${engine.name()} ${colorScheme}`)
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
