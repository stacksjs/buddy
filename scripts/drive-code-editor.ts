import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from 'playwright-core'
import type { Command } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'
import { workspaceGitEnvironment } from '../packages/server/src/git-environment'
import { serve } from '../packages/server/src/server'

// Drive the built-in multi-document workspace code editor end to end:
// multi-tab open, disambiguated labels, syntax highlighting, line numbers,
// git diff gutter markers, Cmd+1..9 tab switching, Cmd+S atomic save,
// Cmd+P quick file picker, new file creation, Cmd+W tab close, and
// light/dark hover transitions with zero console/page errors.
const root = mkdtempSync(join(tmpdir(), 'harness-code-editor-'))
const projectPath = join(root, 'Editor Workspace')
mkdirSync(join(projectPath, 'src'), { recursive: true })
mkdirSync(join(projectPath, 'nested'), { recursive: true })
mkdirSync(join(projectPath, 'other'), { recursive: true })
mkdirSync(join(projectPath, 'docs'), { recursive: true })

writeFileSync(join(projectPath, 'src/alpha.ts'), 'export function greet(name: string): string {\n  return `hello ${name}`\n}\n')
writeFileSync(join(projectPath, 'src/beta.ts'), 'export const count = 1\nexport const doubled = count * 2\n')
writeFileSync(join(projectPath, 'nested/index.ts'), 'export const nested = true\n')
writeFileSync(join(projectPath, 'other/index.ts'), 'export const other = true\n')
writeFileSync(join(projectPath, 'docs/notes.md'), '# Editor Notes\n\nBuilt right into Buddy.\n')

const git = (...args: string[]) => execFileSync('git', args, { cwd: projectPath, env: workspaceGitEnvironment(), stdio: 'pipe' })
git('init')
git('config', 'user.name', 'Test Author')
git('config', 'user.email', 'test@example.com')
git('add', '.')
git('commit', '-m', 'initial workspace')

const onDisk = (rel: string) => readFileSync(join(projectPath, rel), 'utf8')
const databasePath = join(root, 'fixture.sqlite')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}

const host = await serve({
  port: 0,
  databasePath,
  resolveDriver: () => ({
    kind: 'claude',
    async probe() { return { status: 'ready' } },
    async create() {
      return {
        async *startTurn() {
          yield { type: 'turn-complete', finalResponse: 'Ready.', tokensIn: 1, tokensOut: 1, costMicros: 0 }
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
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await engine.launch(process.env.HARNESS_BROWSER_PATH ? { executablePath: process.env.HARNESS_BROWSER_PATH } : {})
const scheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'

try {
  let next = 0
  const send = async (command: Command) => {
    const id = `code-editor-${++next}`
    await host.engine.dispatch({ id, at: Date.now(), command })
    return derivedId(id)
  }
  await send({ type: 'workspace.register', path: projectPath, trusted: true })
  const workspace = [...host.engine.current.workspaces.values()].find(row => row.path.endsWith('Editor Workspace'))!
  const sessionId = await send({ type: 'session.create', workspaceId: workspace.id, driverKind: 'claude' })

  const base = `http://127.0.0.1:${host.server.port}`
  const page = await browser.newPage({
    viewport: { width: 1360, height: 860 },
    colorScheme: scheme,
    reducedMotion: 'no-preference',
  })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(60_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`)
  })

  await page.goto(`${base}/s/${sessionId}`)
  await page.waitForLoadState('load')
  await page.getByRole('button', { name: 'Workspace files', exact: true }).click()

  const files = page.getByRole('region', { name: 'Files', exact: true })
  const treeRow = (rel: string) => files.locator(`[data-workspace-file-row][data-file-path="${rel}"]`)
  const tabItem = (rel: string) => files.locator(`[data-workspace-tab][data-tab-path="${rel}"]`)
  const editorInput = files.getByRole('textbox', { name: 'File text' })
  const codeEditor = files.locator('[data-workspace-code-editor]')

  // Expand src/ and open both alpha.ts and beta.ts into the multi-tab bar.
  await treeRow('src').click()
  await treeRow('src/alpha.ts').click()
  await files.getByRole('heading', { name: 'alpha.ts', exact: true }).waitFor()
  await treeRow('src/beta.ts').click()
  await files.getByRole('heading', { name: 'beta.ts', exact: true }).waitFor()

  // Verify both tabs appear in the tab bar.
  await tabItem('src/alpha.ts').waitFor()
  await tabItem('src/beta.ts').waitFor()
  assert.equal(await tabItem('src/beta.ts').getAttribute('aria-selected'), 'true')

  // Verify 150ms ease-in-out transition on tab item.
  const tabTransition = await files.locator('[data-workspace-tab-item]').first().evaluate(el => getComputedStyle(el).transitionDuration)
  assert.ok(tabTransition.includes('0.15s'), `expected 0.15s transition, got: ${tabTransition}`)

  // Verify secondary external editor button is still available.
  assert.equal(await files.locator('[data-workspace-file-editor]').isVisible(), true)

  // Switch to tab 1 via Control+1 and enter built-in CodeEditor mode.
  await tabItem('src/beta.ts').focus()
  await page.keyboard.press('Control+1')
  await files.getByRole('heading', { name: 'alpha.ts', exact: true }).waitFor()
  await files.getByRole('button', { name: 'Edit', exact: true }).click()
  await codeEditor.locator('[data-workspace-file-text]:focus').waitFor()
  // Wait for @stacksjs/components CodeEditorController to mount and paint syntax tokens + line numbers.
  await page.waitForFunction(() => Boolean(document.querySelector('[data-workspace-code-editor][data-ce-ready]')))
  await page.waitForFunction(() => document.querySelectorAll('[data-workspace-code-editor] .tok-keyword').length > 0)
  await page.waitForFunction(() => document.querySelectorAll('[data-workspace-code-editor] .stx-ce-number').length >= 3)

  // Edit alpha.ts and verify dirty indicator dot appears on tab 1.
  const updatedAlpha = 'export function greet(name: string): string {\n  return `hi ${name}`\n}\nexport const added = true\n'
  await editorInput.fill(updatedAlpha)
  await files.locator('[data-workspace-tab-item][data-dirty="true"] [data-tab-path="src/alpha.ts"]').waitFor()

  // Switch to tab 2 via Control+2, edit beta.ts, then switch back to tab 1 via Control+1.
  await editorInput.press('Control+2')
  await files.getByRole('heading', { name: 'beta.ts', exact: true }).waitFor()
  await files.getByRole('button', { name: 'Edit', exact: true }).click()
  await codeEditor.locator('[data-workspace-file-text]:focus').waitFor()
  await editorInput.fill('export const count = 2\nexport const doubled = count * 2\n')
  await files.locator('[data-workspace-tab-item][data-dirty="true"] [data-tab-path="src/beta.ts"]').waitFor()

  await editorInput.press('Control+1')
  await files.getByRole('heading', { name: 'alpha.ts', exact: true }).waitFor()
  assert.equal(await editorInput.inputValue(), updatedAlpha)

  // Save alpha.ts via Control+s and verify atomic disk write + git diff gutter markers.
  await editorInput.press('Control+s')
  await files.getByText('Saved.', { exact: true }).waitFor()
  assert.equal(onDisk('src/alpha.ts'), updatedAlpha)
  // Dirty indicator on alpha.ts is cleared, while beta.ts stays dirty.
  assert.equal(await files.locator('[data-workspace-tab-item][data-dirty="true"] [data-tab-path="src/alpha.ts"]').count(), 0)
  assert.equal(await files.locator('[data-workspace-tab-item][data-dirty="true"] [data-tab-path="src/beta.ts"]').count(), 1)
  // Git diff gutter markers render in Source view and live CodeEditor!
  await files.locator('[data-workspace-source-git] [data-git-diff="modified"]').first().waitFor()
  await files.locator('[data-workspace-source-git] [data-git-diff="added"]').first().waitFor()
  await files.getByRole('button', { name: 'Edit', exact: true }).click()
  await files.locator('[data-workspace-code-editor] .stx-ce-number[data-git-diff="modified"]').first().waitFor()
  await files.locator('[data-workspace-code-editor] .stx-ce-number[data-git-diff="added"]').first().waitFor()
  if (output) await page.screenshot({ path: join(output, `code-editor-live-${scheme}.png`), animations: 'disabled' })

  // Quick File Picker (Control+p) opens nested/index.ts and other/index.ts with disambiguated labels.
  await editorInput.press('Control+p')
  const quickOpen = page.getByRole('dialog', { name: 'Quick open file' })
  await quickOpen.waitFor()
  const quickInput = quickOpen.getByRole('searchbox', { name: 'Quick open file' })
  await quickInput.fill('nested/index.ts')
  await quickOpen.locator('[data-workspace-quick-open-item][data-file-path="nested/index.ts"]').waitFor()
  if (output) await page.screenshot({ path: join(output, `code-editor-quick-open-${scheme}.png`), animations: 'disabled' })
  await quickInput.press('Enter')
  await files.getByRole('heading', { name: 'index.ts', exact: true }).waitFor()

  await page.keyboard.press('Control+p')
  await quickOpen.waitFor()
  await quickInput.fill('other/index.ts')
  await quickOpen.locator('[data-workspace-quick-open-item][data-file-path="other/index.ts"]').waitFor()
  await quickInput.press('Enter')
  await tabItem('nested/index.ts').getByText('nested/index.ts').waitFor()
  await tabItem('other/index.ts').getByText('other/index.ts').waitFor()

  // Create a new file safely inside the workspace and save it.
  await files.getByRole('button', { name: 'New file', exact: true }).click()
  const newPathInput = files.getByRole('textbox', { name: 'New file path' })
  await newPathInput.fill('src/gamma.ts')
  await files.getByRole('button', { name: 'Create', exact: true }).click()
  await files.getByRole('heading', { name: 'gamma.ts', exact: true }).waitFor()
  await editorInput.fill('export const gamma = 3\n')
  await editorInput.press('Control+s')
  await files.getByText('Saved.', { exact: true }).waitFor()
  assert.equal(onDisk('src/gamma.ts'), 'export const gamma = 3\n')

  // Close the active clean tab via Control+w.
  await tabItem('src/gamma.ts').focus()
  await page.keyboard.press('Control+w')
  await page.waitForFunction(() => !document.querySelector('[data-workspace-tab][data-tab-path="src/gamma.ts"]'))

  assert.deepEqual(errors, [])
  console.log('CODE EDITOR PASS', engine.name(), scheme)
}
finally {
  await browser.close()
  host.stop()
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
