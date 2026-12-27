/** Draws on an attached image, names a folder in a message, and copies a table as a picture. */
import type { ProviderEvent } from '../packages/drivers/src/types'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { launchBrowser } from './support/browser'
import { until } from './support/until'

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'harness-composer-images-')))
const databasePath = join(dir, 'fixture.sqlite')
const project = join(dir, 'Picture project')
mkdirSync(join(project, 'src/screens'), { recursive: true })
writeFileSync(join(project, 'src/screens/home.ts'), 'export {}\n')
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}

const received: string[] = []
const answer = '| Screen | Notes |\n| :-- | --: |\n| Home | ' + 'A long note that has to wrap. '.repeat(6) + '|\n| Settings | Short |'
const host = await serve({ port: 0, databasePath, scratchDirectory: join(dir, 'scratch'), resolveDriver: () => ({
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create() {
    return {
      async *startTurn({ text }): AsyncIterable<ProviderEvent> {
        received.push(text)
        yield { type: 'assistant-delta', text: answer }
        yield { type: 'turn-complete', finalResponse: answer, tokensIn: 1, tokensOut: 1, costMicros: 0 }
      },
      async respondApproval() {}, async interrupt() {}, async stop() {},
    }
  },
}) })
const colorScheme = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const output = process.env.HARNESS_SCREENSHOT_DIR
if (output) mkdirSync(output, { recursive: true })
const engine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const browser = await launchBrowser(engine)
try {
  await host.engine.dispatch({ id: 'project', at: Date.now(), command: { type: 'workspace.register', path: project, trusted: true } })
  await host.engine.dispatch({ id: 'thread', at: Date.now(), command: { type: 'session.create', workspaceId: derivedId('project'), driverKind: 'claude' } })
  const context = await browser.newContext({ colorScheme, viewport: { width: 1200, height: 900 },
    ...(engine === chromium ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}) })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  await page.goto(`${host.server.url}s/${derivedId('thread')}`)
  await page.locator('[data-attach-composer]:not([disabled])').waitFor()

  // A plain white picture, so any other color in the saved file was drawn.
  const picture = Buffer.from(await page.evaluate(async () => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 800, height: 400 })
    const context = canvas.getContext('2d')!
    context.fillStyle = '#fff'
    context.fillRect(0, 0, 800, 400)
    return canvas.toDataURL('image/png').split(',')[1]!
  }), 'base64')
  await page.locator('[data-composer-file-input]').setInputFiles({ name: 'home screen.png', mimeType: 'image/png', buffer: picture })
  await page.getByRole('button', { name: 'Draw on home screen.png' }).click()
  const dialog = page.getByRole('dialog', { name: 'Draw on home screen.png' })
  const canvas = dialog.locator('[data-image-annotation-canvas]')
  const save = dialog.getByRole('button', { name: 'Use drawing' })
  await page.waitForFunction(() => (document.querySelector('[data-image-annotation-canvas]') as HTMLCanvasElement | null)?.width === 800)
  assert.equal(await save.isDisabled(), true)
  const box = (await canvas.boundingBox())!
  const drag = async (from: [number, number], to: [number, number]) => {
    await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1])
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 })
    await page.mouse.up()
  }
  await drag([0.1, 0.5], [0.4, 0.5])
  await page.keyboard.press('a')
  assert.equal(await dialog.getByRole('button', { name: 'Arrow' }).getAttribute('aria-pressed'), 'true')
  await dialog.getByRole('button', { name: 'Green' }).click()
  await drag([0.5, 0.2], [0.8, 0.8])
  await dialog.getByRole('button', { name: 'Undo' }).click()
  await drag([0.6, 0.2], [0.9, 0.8])
  await dialog.getByRole('button', { name: 'Text', exact: true }).click()
  await page.mouse.click(box.x + box.width * 0.1, box.y + box.height * 0.1)
  await dialog.getByLabel('Text label').fill('Move this')
  if (output) await page.screenshot({ path: join(output, 'image-annotation.png') })
  await page.keyboard.press('Enter')
  await save.click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Draw on home screen.png' }).waitFor()
  const files = page.locator('[data-composer-file]')
  assert.equal(await files.count(), 1, 'the drawing replaces the image')
  const pixels = await files.locator('img').evaluate(async (image) => {
    const bitmap = await createImageBitmap(await (await fetch((image as HTMLImageElement).src)).blob())
    const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height })
    const context = canvas.getContext('2d')!
    context.drawImage(bitmap, 0, 0)
    const at = (x: number, y: number) => [...context.getImageData(x, y, 1, 1).data.slice(0, 3)]
    return { size: [bitmap.width, bitmap.height], stroke: at(200, 200), arrow: at(600, 200), undone: at(480, 152), empty: at(780, 20) }
  })
  assert.deepEqual(pixels, { size: [800, 400], stroke: [239, 68, 68], arrow: [34, 197, 94], undone: [255, 255, 255], empty: [255, 255, 255] })

  const message = page.getByRole('textbox', { name: 'Message', exact: true })
  await message.fill('Look at @screens')
  await page.getByRole('option', { name: /screens\// }).first().click()
  assert.equal(await message.inputValue(), 'Look at `src/screens/` ')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByText('Copy table').waitFor()
  assert.ok(received[0]!.includes('`src/screens/`'), received[0])

  await page.getByText('Copy table').click()
  if (output) await page.screenshot({ path: join(output, 'table-menu.png') })
  if (engine === chromium) {
    await page.getByRole('button', { name: 'Copy as image' }).click()
    await until(() => page.evaluate(async () => (await navigator.clipboard.read())[0]?.types.includes('image/png')))
    const image = await page.evaluate(async () => {
      const blob = await (await navigator.clipboard.read())[0]!.getType('image/png')
      const bytes = new Uint8Array(await blob.arrayBuffer())
      const { width, height } = await createImageBitmap(blob)
      return { width, height, data: btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join('')) }
    })
    assert.ok(image.width > 600 && image.height > 200, `${image.width}x${image.height}`)
    if (output) writeFileSync(join(output, 'table-image.png'), Buffer.from(image.data, 'base64'))
  }
  console.log(`COMPOSER IMAGES PASS ${engine.name()} ${colorScheme}`)
}
finally {
  await browser.close()
  await host.stop()
  rmSync(dir, { recursive: true, force: true })
}
