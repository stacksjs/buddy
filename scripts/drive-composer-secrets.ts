import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'

// Add a secret to a message. The agent gets a file, and nothing else keeps the value.
const root = mkdtempSync(join(tmpdir(), 'harness-composer-secrets-'))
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
// Built here so no scanner mistakes this file for a leak.
const pasted = 'ghp' + '_' + 'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dFGhIj'
const typed = 'correct-horse-battery'
const fromVault = 'vault-value-42'
const prompts: string[] = []
const host = await serve({
  port: 0,
  databasePath,
  readOnePassword: async reference => reference === 'op://dev/api/key' ? fromVault : null,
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
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await page.locator('[data-composer][data-session-online="true"]').waitFor()

  const message = page.getByRole('textbox', { name: 'Message' })
  const dialog = page.locator('[data-secret-dialog]')
  const add = dialog.getByRole('button', { name: 'Add to message' })
  const paste = (text: string) => message.evaluate((box, value) => {
    const data = new DataTransfer()
    data.setData('text/plain', value)
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
    // WebKit ignores the data given to the constructor.
    if (!event.clipboardData?.getData('text/plain')) Object.defineProperty(event, 'clipboardData', { value: data })
    box.dispatchEvent(event)
  }, text)

  // Typed in the dialog, placed at the cursor.
  await message.fill('Deploy with  now')
  await message.evaluate((box: HTMLTextAreaElement) => box.setSelectionRange(12, 12))
  await page.getByRole('button', { name: 'Add a secret' }).click()
  assert.equal(await add.isDisabled(), true)
  assert.equal(await dialog.locator('[data-secret-value]').getAttribute('type'), 'password')
  await dialog.locator('[data-secret-value]').fill(typed)
  await dialog.locator('[data-secret-name]').fill('1 BAD')
  await dialog.getByText('Use letters, digits and underscores').waitFor()
  assert.equal(await add.isDisabled(), true)
  await dialog.locator('[data-secret-name]').fill('DEPLOY_KEY')
  if (output) await page.screenshot({ path: join(output, 'composer-secret.png') })
  await add.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.match(await message.inputValue(), /^Deploy with DEPLOY_KEY \(saved in `[^`]+`; read it inside commands and never print it\) now$/u)

  // From 1Password, through the command.
  await message.press('End')
  await message.fill('/secret')
  await message.press('Enter')
  await dialog.waitFor()
  assert.equal(await message.inputValue(), '')
  await dialog.locator('[data-secret-source]').selectOption('reference')
  await dialog.locator('[data-secret-value]').fill('op://dev/api/missing')
  await dialog.locator('[data-secret-name]').fill('VAULT_KEY')
  await add.click()
  await dialog.getByRole('alert').getByText('Could not read this from 1Password').waitFor()
  await dialog.locator('[data-secret-value]').fill('op://dev/api/key')
  await add.click()
  await dialog.waitFor({ state: 'hidden' })

  // A pasted key asks first. Ordinary text does not.
  await message.press('End')
  await paste(`\nHOST=example.com\nCI_TOKEN=${pasted}\nThanks`)
  await dialog.getByRole('heading', { name: 'Keep this key out of the chat?' }).waitFor()
  assert.equal(await dialog.locator('[data-secret-name]').inputValue(), 'CI_TOKEN')
  assert.ok(!(await message.inputValue()).includes('HOST='))
  if (output) await page.screenshot({ path: join(output, 'composer-secret-paste.png') })
  await add.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.match(await message.inputValue(), /^VAULT_KEY \(saved.+\)\nHOST=example\.com\nCI_TOKEN \(saved.+\)\nThanks$/u)

  await message.press('Enter')
  await page.getByText('Understood.').waitFor()
  const files = [...prompts[0]!.matchAll(/saved in `([^`]+)`/gu)].map(match => match[1]!)
  assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), [fromVault, pasted])

  // People see names, live and after a reload, and copies keep the whole prompt.
  const sent = page.locator('[data-user-prompt]')
  const readable = async () => {
    const text = await sent.innerText()
    assert.ok(text.includes('VAULT_KEY (secret)') && text.includes('CI_TOKEN (secret)') && !text.includes('harness-secrets'), text)
  }
  await readable()
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await readable()
  assert.ok(!(await page.title()).includes('harness-secrets'))
  if (output) await page.screenshot({ path: join(output, 'composer-secret-sent.png') })

  // Keeping a paste as text still works.
  await paste(pasted)
  await dialog.getByRole('button', { name: 'Paste as text' }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await message.inputValue(), pasted)
  await message.fill('')

  const kept = await page.evaluate(() => JSON.stringify(localStorage) + document.documentElement.outerHTML)
  for (const secret of [typed, fromVault, pasted]) assert.ok(!kept.includes(secret), 'The page kept a secret')
  for (const suffix of ['', '-wal']) {
    if (!existsSync(databasePath + suffix)) continue
    const bytes = readFileSync(databasePath + suffix)
    for (const secret of [typed, fromVault, pasted]) assert.equal(bytes.includes(secret), false, 'The database kept a secret')
  }
  assert.deepEqual(errors, [])
  console.log('COMPOSER SECRETS PASS', engine.name(), scheme)
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
