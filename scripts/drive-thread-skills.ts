import type { Command } from '../packages/contract/src/index'
import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'

// Hide a skill from one thread's agent, with a stand-in agent.
const root = mkdtempSync(join(tmpdir(), 'harness-thread-skills-'))
const project = join(root, 'harbor')
mkdirSync(project)
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const launches: (string[] | undefined)[] = []
const prompts: string[] = []
const host = await serve({ port: Number(process.env.HARNESS_HOLD_PORT ?? 0), databasePath, resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create({ hiddenSkills }) {
    launches.push(hiddenSkills)
    return {
      availableSkills: () => ['net-mend', 'tide-check'].filter(name => !hiddenSkills?.includes(name)),
      async *startTurn({ text, providerSessionId }) {
        prompts.push(text)
        if (!providerSessionId) yield { type: 'session-bound', providerSessionId: 'native' }
        yield { type: 'turn-complete', finalResponse: `Reply ${prompts.length}.`, tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {}, async interrupt() {}, async stop() {},
    }
  },
}) })
const send = async (id: string, command: Command) => {
  await host.engine.dispatch({ id, at: Date.now(), command })
  return derivedId(id)
}
await send('workspace', { type: 'workspace.register', path: project, trusted: true })
const sessionId = await send('thread', { type: 'session.create', workspaceId: [...host.engine.current.workspaces.keys()][0]!, driverKind: 'claude' })
if (process.env.HARNESS_HOLD_PORT) await new Promise(() => { console.log('Open /s/' + sessionId) })

const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const browser = await launchBrowser(process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium)
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 }, colorScheme: scheme, reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${host.server.port}/s/${sessionId}`)
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  const message = page.getByRole('textbox', { name: 'Message' })
  const ask = async (text: string, reply: string) => {
    await message.fill(text)
    await message.press('Enter')
    await page.getByText(reply).waitFor()
  }
  const skills = page.getByRole('group', { name: 'Skills for this thread' })
  const openSkills = async () => {
    await page.locator('[data-thread-actions-trigger]').click()
    await page.getByRole('button', { name: 'Skills', exact: true }).click()
    await skills.waitFor()
  }

  // Claude Code names its skills once it has started.
  await openSkills()
  await skills.getByText('Send a message first.', { exact: false }).waitFor()
  await page.keyboard.press('Escape')
  await ask('Hello', 'Reply 1.')

  await openSkills()
  await skills.getByRole('checkbox', { name: 'net-mend' }).uncheck()
  await skills.getByText('The agent gets this with your next message.').waitFor()
  assert.equal(await skills.getByRole('checkbox', { name: 'tide-check' }).isChecked(), true)
  if (output) await page.screenshot({ path: join(output, `skills-${scheme}.png`) })
  await page.keyboard.press('Escape')
  await ask('Again', 'Reply 2.')
  assert.deepEqual(launches, [undefined, ['net-mend']])
  assert.match(prompts[1]!, /^Again\n\nThe user turned these skills off for this thread\..*: net-mend\./u)

  // It is still listed after a reload, so it can be turned back on.
  await page.reload()
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await openSkills()
  const hidden = skills.getByRole('checkbox', { name: 'net-mend' })
  assert.equal(await hidden.isChecked(), false)
  // A hidden skill shows at once. The others come when the agent has answered.
  await skills.getByRole('checkbox', { name: 'tide-check' }).waitFor()
  await hidden.click()
  await skills.getByText('The agent gets this with your next message.').waitFor()
  await skills.getByRole('checkbox', { name: 'net-mend', checked: true }).waitFor()
  await page.keyboard.press('Escape')
  await ask('Once more', 'Reply 3.')
  assert.deepEqual(launches, [undefined, ['net-mend'], undefined])
  await ask('And again', 'Reply 4.')
  assert.equal(prompts[3], 'And again')
  assert.deepEqual(errors, [])
  console.log('A thread hides a skill from its agent and gives it back')
}
finally {
  await browser.close()
  await host.stop()
  rmSync(root, { recursive: true, force: true })
}
