import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { serve } from '../packages/server/src/index'

const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })

const folder = mkdtempSync(join(tmpdir(), 'harness-license-drive-'))
const databasePath = join(folder, 'fixture.sqlite')
const db = new Database(databasePath)
db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
db.close()

const app = await serve({ port: 0, databasePath })
const origin = 'http://127.0.0.1:' + app.server.port
try {
  const browser = await launchBrowser(engine)
  try {
    const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
    const from = '/?draft=web_license_0'
    for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]]) {
      const page = await browser.newPage({ colorScheme, viewport: { width, height }, reducedMotion: 'reduce' })
      try {
        page.setDefaultTimeout(20_000)
        const capture = (scene: string) => output
          ? page.screenshot({ path: join(output, `${engine.name()}-${colorScheme}-${width}x${height}-${scene}.png`), animations: 'disabled' })
          : Promise.resolve()
        await page.goto(origin + '/settings/about?' + new URLSearchParams({ from }))
        const about = page.getByRole('heading', { name: 'About', exact: true })
        await about.waitFor()
        const open = page.getByRole('link', { name: 'View licenses' })
        await open.focus()
        await page.keyboard.press('Enter')
        await page.getByRole('heading', { name: 'Open source licenses' }).waitFor()
        assert.equal(new URL(page.url()).searchParams.get('from'), from)
        const search = page.getByRole('searchbox', { name: 'Search licenses' })
        await search.fill('nothing-match-demo')
        await page.getByText('No matching licenses').waitFor()
        assert.equal(await page.getByRole('list', { name: 'Installed packages' }).getByRole('link').count(), 0)
        await search.fill('markdown-it MIT')
        const entry = page.getByRole('link', { name: /markdown-it Host server/ }).first()
        await entry.waitFor()
        await capture('search')
        await entry.focus()
        await page.keyboard.press('Enter')
        await page.getByRole('heading', { name: 'markdown-it', exact: true }).waitFor()
        assert.match(await page.locator('[data-license-notice]').first().innerText(), /Permission is hereby granted/)
        const upstream = page.getByRole('link', { name: 'Project source' })
        assert.equal(await upstream.getAttribute('href'), 'https://github.com/markdown-it/markdown-it')
        assert.match(await upstream.getAttribute('rel') ?? '', /noopener/u)
        assert.ok(await page.locator('body').evaluate(body => body.scrollWidth <= body.clientWidth + 1))
        await capture('notice')
        await page.getByRole('link', { name: 'Open source licenses' }).click()
        assert.equal(await search.inputValue(), 'markdown-it MIT')
        await page.getByRole('link', { name: 'About', exact: true }).click()
        await about.waitFor()
        assert.equal(new URL(page.url()).searchParams.get('from'), from)
        const runtime = new URLSearchParams({ from, package: 'native:bun@' + Bun.version })
        await page.goto(origin + '/settings/about/licenses?' + runtime)
        await page.getByRole('heading', { name: 'Bun', exact: true }).waitFor()
        assert.match(await page.locator('[data-license-notice]').first().innerText(), /JavaScriptCore/u)
        assert.equal(await page.getByRole('link', { name: 'Upstream license' }).getAttribute('href'),
          'https://github.com/oven-sh/bun/blob/bun-v' + Bun.version + '/LICENSE.md')
        await capture('native-runtime')
        console.log('PASS', engine.name(), colorScheme, `${width}x${height}`)
      }
      finally {
        await page.close()
      }
    }
  }
  finally {
    await browser.close()
  }
}

finally {
  app.stop()
  rmSync(folder, { recursive: true, force: true })
}
