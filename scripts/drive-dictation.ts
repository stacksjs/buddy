import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { loadEffectivePolicy } from '../packages/server/src/managed-policy'
import { serve } from '../packages/server/src/server'

// Speak into the message box, with a stand-in for the browser's speech service.
const root = mkdtempSync(join(tmpdir(), 'harness-dictation-'))
const project = join(root, 'api')
mkdirSync(project)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const prompts: string[] = []
let allowed = true
const host = await serve({
  port: 0,
  databasePath,
  policy: () => ({ ...loadEffectivePolicy({ env: {} }), allowVoiceDictation: allowed }),
  resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn({ text }: { text: string }) {
          prompts.push(text)
          yield { type: 'turn-complete', finalResponse: 'Understood.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
        },
        async respondApproval() {},
        async interrupt() {},
        async stop() {},
      }
    },
  }),
})
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})

try {
  const send = async (id: string, command: Command) => {
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send('workspace', { type: 'workspace.register', path: project, trusted: true })
  const workspaceId = [...host.engine.current.workspaces.keys()][0]!
  const sessionId = await send('thread', { type: 'session.create', workspaceId, driverKind: 'claude' })
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, colorScheme: scheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    class Speech {
      continuous = false
      interimResults = false
      lang = ''
      onresult: ((event: unknown) => void) | null = null
      onerror: ((event: { error: string }) => void) | null = null
      onend: (() => void) | null = null
      start() { Object.assign(window, { speech: this }) }
      stop() { this.onend?.() }
      abort() {}
    }
    Object.assign(window, { SpeechRecognition: Speech, webkitSpeechRecognition: Speech })
  })
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await page.locator('[data-composer][data-session-online="true"]').waitFor()

  const message = page.getByRole('textbox', { name: 'Message' })
  const start = page.getByRole('button', { name: 'Dictate', exact: true })
  const stop = page.getByRole('button', { name: 'Stop dictation' })
  const status = page.locator('[data-dictation-status]')
  const hear = (transcript: string, isFinal: boolean) => page.evaluate(({ transcript, isFinal }) => {
    const { speech } = window as unknown as { speech: { onresult?: (event: unknown) => void } }
    speech.onresult?.({ resultIndex: 0, results: [{ isFinal, 0: { transcript } }] })
  }, { transcript, isFinal })

  await message.fill('Please fix , thanks')
  await message.evaluate((box: HTMLTextAreaElement) => box.setSelectionRange(11, 11))
  await start.click()
  await status.getByText('Listening.').waitFor()
  await hear('the sign', false)
  await status.getByText('the sign', { exact: true }).waitFor()
  assert.equal(await message.inputValue(), 'Please fix , thanks')
  if (output) await page.screenshot({ path: join(output, 'dictation.png') })
  await hear('the sign-in page', true)
  assert.equal(await message.inputValue(), 'Please fix the sign-in page, thanks')
  await stop.click()
  await start.waitFor()

  // By keyboard, sent while still speaking. Late words must not reach the next message.
  await message.fill('')
  await message.press('Alt+Shift+M')
  await stop.waitFor()
  await hear('Deploy it', false)
  await message.press('Enter')
  await page.getByText('Understood.').waitFor()
  assert.deepEqual(prompts, ['Deploy it'])
  await start.waitFor()
  await hear('Too late', true)
  assert.equal(await message.inputValue(), '')

  await start.click()
  await page.evaluate(() => (window as unknown as { speech: { onerror: (event: { error: string }) => void } }).speech.onerror({ error: 'not-allowed' }))
  await status.getByText('Allow microphone access').waitFor()

  // A policy turns it off.
  allowed = false
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await page.getByRole('button', { name: 'Add a secret' }).waitFor()
  assert.equal(await page.locator('[data-dictate]').isVisible(), false)
  assert.deepEqual(errors, [])
  console.log('DICTATION PASS', engine.name(), scheme)
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
