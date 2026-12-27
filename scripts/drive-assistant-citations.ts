import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import type { ProviderEvent } from '../packages/drivers/src/types'
import { splitAssistantCitations } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

const root = mkdtempSync(join(tmpdir(), 'harness-assistant-citations-'))
const databasePath = join(root, 'fixture.sqlite')
const workspacePath = join(root, 'fixture-project')
mkdirSync(workspacePath)
{
  using database = new Database(databasePath)
  database.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  database.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  database.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const gate = Promise.withResolvers<void>()
const received: string[] = []
const firstReply = 'The workspace uses **two separate paths**.\n\nKeep the shorter route for the fixture.'
const host = await serve({ port: 0, databasePath, resolveDriver: () => ({
  kind: 'codex',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn({ text }): AsyncIterable<ProviderEvent> {
        received.push(text)
        if (text === 'Hold the next turn') {
          yield { type: 'assistant-delta', text: 'Holding the queued turn.' }
          await gate.promise
        }
        const answer = text === 'Describe the workspace' ? firstReply : 'Fixture response.'
        yield { type: 'assistant-delta', text: answer }
        yield { type: 'turn-complete', finalResponse: answer, tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {},
      async interrupt() {},
      async stop() { gate.resolve() },
    }
  },
}) })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const destination = process.env.HARNESS_SCREENSHOT_DIR
if (destination) mkdirSync(destination, { recursive: true })
const browser = await launchBrowser(engine)

try {
  const at = 1770000000000
  const workspaceId = derivedId('citation-project')
  const sessionId = derivedId('citation-session')
  await host.engine.dispatch({ id: 'citation-project', at, command: { type: 'workspace.register', path: workspacePath, trusted: true } })
  await host.engine.dispatch({ id: 'citation-session', at, command: { type: 'session.create', workspaceId, driverKind: 'codex' } })
  const thread = `http://127.0.0.1:${host.server.port}/s/${sessionId}`
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme, timezoneId: 'UTC', reducedMotion: 'reduce' })
  await page.clock.setFixedTime(at)
  page.setDefaultTimeout(12000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') console.error('Browser:', message.text())
  })
  const shot = async (name: string) => {
    if (destination) await page.screenshot({ path: join(destination, name + '.png'), animations: 'disabled' })
  }
  const message = page.getByRole('textbox', { name: 'Message', exact: true })
  const conversation = page.getByRole('region', { name: 'Conversation' })
  const cite = page.getByRole('button', { name: 'Cite selection in composer' })
  const quote = page.locator('[data-preview-assistant-citation]')
  const dialog = page.getByRole('dialog', { name: 'Assistant quote', exact: true })
  const send = () => page.locator('[data-composer][data-session-online="true"] [data-send]:enabled').click()
  await page.goto(thread)
  await message.fill('Describe the workspace')
  await send()
  const response = conversation.locator('[data-response]').getByText('two separate paths', { exact: true })
  await response.waitFor()

  const select = async (part: typeof response) => {
    await part.evaluate((element) => {
      const selection = element.ownerDocument.getSelection()!
      const range = element.ownerDocument.createRange()
      range.selectNodeContents(element)
      selection.removeAllRanges()
      selection.addRange(range)
    })
  }
  await conversation.focus()
  await select(response)
  await cite.waitFor()
  await shot('cite-selection-desktop')
  await page.keyboard.press('Tab')
  assert.ok(await cite.evaluate(element => element === element.ownerDocument.activeElement))
  await page.keyboard.press('Enter')
  await dialog.getByText('two separate paths', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await quote.getByText('two separate paths', { exact: true }).waitFor()
  assert.equal(await message.inputValue(), '')

  await page.reload()
  await quote.waitFor()
  await quote.click()
  await dialog.getByText('two separate paths', { exact: true }).waitFor()
  await dialog.getByRole('textbox', { name: 'Comment' }).fill('Compare them before recommending one.')
  await dialog.getByRole('button', { name: 'Save comment' }).click()
  await quote.getByText('Compare them before recommending one.', { exact: true }).waitFor()
  await quote.click()
  const viewports = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height })
    const bounds = await dialog.boundingBox()
    assert.ok(bounds && bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth === window.innerWidth))
    await shot(`quote-comment-${width}x${height}`)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await dialog.getByRole('link', { name: 'View source response' }).click()
  await page.waitForURL(/#turn-\d+-quote-response-\d+-\d+-[a-z\d]+$/u)
  await page.locator('[data-linked-turn]').waitFor()
  assert.ok(await page.evaluate(() => CSS.highlights?.has('harness-assistant-quote') || Boolean(document.querySelector('[data-cited-response]'))))

  await page.getByRole('button', { name: 'Stashed prompts', exact: true }).click()
  await page.getByRole('button', { name: 'Stash draft', exact: true }).click()
  await quote.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Stashed prompts (1)', exact: true }).click()
  await page.getByRole('button', { name: 'Restore Compare them before recommending one.', exact: true }).click()
  await quote.waitFor()
  assert.equal(await message.inputValue(), '')

  const holding = await browser.newPage()
  await holding.goto(thread)
  await holding.getByRole('textbox', { name: 'Message', exact: true }).fill('Hold the next turn')
  await holding.locator('[data-composer][data-session-online="true"] [data-send]:enabled').click()
  await conversation.getByText('Holding the queued turn.').waitFor()
  await page.getByRole('button', { name: 'Queue', exact: true }).click()
  const queued = page.locator('[data-follow-up]').filter({ hasText: 'Compare them before recommending one.' })
  await queued.getByRole('button', { name: 'Edit queued message', exact: true }).click()
  await quote.click()
  await dialog.getByRole('textbox', { name: 'Comment' }).fill('Compare both paths in two sentences.')
  await dialog.getByRole('button', { name: 'Save comment' }).click()
  await message.fill('Explain the quoted claim.')
  await page.getByRole('button', { name: 'Save edit', exact: false }).click()
  await page.locator('[data-follow-up]').getByText('Explain the quoted claim.', { exact: false }).waitFor()
  gate.resolve()
  const sent = conversation.locator('[data-sent-citation]').last()
  const openSent = async (phase: string) => {
    try { await sent.getByText('Assistant quote', { exact: true }).click() }
    catch (error) {
      console.error(phase, await conversation.locator('[data-turn]').evaluateAll(rows => rows.map(row => ({
        prompt: row.querySelector('[data-user-prompt]')?.textContent,
        citations: row.querySelectorAll('[data-sent-citation]').length,
        hasEncoding: row.querySelector('[data-user-prompt]')?.hasAttribute('data-cited-prompt'),
      }))), 'provider calls:', received.length)
      await shot('missing-sent-quote-' + phase)
      throw error
    }
  }
  await openSent('live')
  await sent.getByText('Compare both paths in two sentences.', { exact: true }).waitFor()
  await conversation.getByText('Fixture response.', { exact: true }).last().waitFor()
  const prompt = received.find(text => text.includes('<assistant_citations>'))
  assert.ok(prompt)
  assert.match(prompt, /^Explain the quoted claim\./u)
  assert.match(prompt, /"quote":"two separate paths","userComment":"Compare both paths in two sentences\."/u)
  assert.doesNotMatch(prompt, /harness-citation:/u)
  assert.equal(received.filter(text => text.includes('<assistant_citations>')).length, 1)
  assert.equal(splitAssistantCitations(host.engine.current.sessions.get(sessionId)!.turns.at(-1)!.prompt).citations[0]?.text, 'two separate paths')

  await page.reload()
  await openSent('reloaded')
  await sent.getByText('Compare both paths in two sentences.', { exact: true }).waitFor()
  await shot('sent-quote-desktop')
  await message.focus()
  await page.keyboard.press('ArrowUp')
  assert.equal(await message.inputValue(), 'Explain the quoted claim.')
  await quote.getByText('Compare both paths in two sentences.', { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Remove assistant quote', exact: true }).click()
  await message.fill('')

  const phone = await browser.newPage({ viewport: { width: 360, height: 800 }, colorScheme, hasTouch: true, reducedMotion: 'reduce' })
  await phone.goto(thread)
  const phoneSource = phone.locator('[data-response]').getByText('two separate paths', { exact: true })
  await phoneSource.scrollIntoViewIfNeeded()
  await select(phoneSource)
  const phoneCite = phone.getByRole('button', { name: 'Cite selection in composer' })
  await phoneCite.waitFor()
  const bounds = await phoneCite.boundingBox()
  assert.ok(bounds && bounds.height >= 44 && bounds.x >= 0 && bounds.x + bounds.width <= 360)
  await phoneCite.tap()
  await phone.getByRole('dialog', { name: 'Assistant quote' }).getByText('two separate paths', { exact: true }).waitFor()
  if (destination) await phone.screenshot({ path: join(destination, 'quote-comment-phone.png'), animations: 'disabled' })
  await phone.getByRole('button', { name: 'Close assistant quote', exact: true }).tap()
  await phone.getByRole('button', { name: 'Remove assistant quote', exact: true }).tap()
  await phone.locator('[data-composer-citations]').waitFor({ state: 'hidden' })
  assert.equal(await phone.getByRole('textbox', { name: 'Message', exact: true }).inputValue(), '')
  await phoneSource.scrollIntoViewIfNeeded()
  await select(phoneSource)
  await phoneCite.tap()
  await phone.getByRole('button', { name: 'Close assistant quote', exact: true }).tap()
  await phone.locator('[data-composer][data-session-online="true"] [data-send]:enabled').tap()
  await phone.locator('[data-sent-citation]').nth(1).waitFor()
  await phone.locator('[data-turn]').last().getByText('Fixture response.', { exact: true }).waitFor()
  const quoteOnly = received.find(text => text.startsWith('<assistant_citations>'))
  assert.match(quoteOnly ?? '', /"quote":"two separate paths"/u)
  assert.deepEqual(errors, [])
  console.log(`ASSISTANT CITATIONS PASS ${engine.name()} ${colorScheme}`)
}
finally {
  gate.resolve()
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
