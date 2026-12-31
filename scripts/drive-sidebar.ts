/** The sidebar's two views: what goes where, what counts as read, and what a reload keeps. */
import { strict as assert } from 'node:assert'
import process from 'node:process'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'
import { serveSidebarFixture } from './support/sidebar-fixture'

const fixture = await serveSidebarFixture()
const browser = await launchBrowser(process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium)

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light' })
  page.setDefaultTimeout(8000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))

  const section = (kind: string) => page.locator(`[data-sidebar-section][data-section-id^="${kind}-"]`)
  const titles = (kind: string) => section(kind).locator('[data-sidebar-row] [data-sidebar-item]').evaluateAll(rows => rows.map(row => row.getAttribute('href')!))
  const href = (title: string) => `/s/${fixture.ids.get(title)}`
  const row = (title: string) => page.locator(`a[data-sidebar-item][href="${href(title)}"]`)
  const until = async (kind: string, title: string) => page.locator(`[data-section-id^="${kind}-"] a[data-sidebar-item][href="${href(title)}"]`).waitFor().catch(async () => { throw new Error(title + ' is not in ' + kind + ': ' + JSON.stringify(await page.locator('[data-sidebar-section]').evaluateAll(all => all.map(one => one.getAttribute('data-section-id') + ' ' + one.textContent!.replace(/\s+/g, ' '))))) })
  const view = (name: string) => page.getByRole('button', { name, exact: true })

  // Opening a finished thread is what reads it.
  await page.goto(fixture.base)
  await page.waitForLoadState('load')
  await until('done', 'Mobile product page')
  assert.ok((await titles('needs')).includes(href('Split payments')))
  assert.ok((await titles('working')).includes(href('Animated map')))
  await row('Mobile product page').click()
  await page.waitForURL(url => url.pathname === href('Mobile product page'))
  await until('read', 'Mobile product page')

  // The other finished thread is read from the section's own button.
  await section('done').hover()
  await section('done').locator('[data-sidebar-section-action="read-all"]').click()
  await until('read', 'Offline mode')

  // The projects view keeps threads in their project, and both views survive a reload.
  await view('Projects').click()
  await page.locator('[data-section-id^="project-"]').first().waitFor()
  const working = page.locator(`[data-section-id="project-${fixture.workspaces.get('weather-app')}"] a[href="${href('Animated map')}"]`)
  await working.waitFor()
  assert.equal(await view('Projects').getAttribute('aria-pressed'), 'true')
  await section('pinned').locator('button[aria-expanded]').first().click()
  await page.waitForFunction(() => document.cookie.includes('pinned-'))
  await page.reload()
  await page.waitForLoadState('load')
  await working.waitFor()
  assert.equal(await section('pinned').locator('button[aria-expanded]').first().getAttribute('aria-expanded'), 'false')

  // A turn that finishes on a thread nobody has open is done until it is read.
  await view('Inbox').click()
  await until('working', 'Animated map')
  const sessionId = fixture.ids.get('Animated map')!
  const turnId = fixture.host.engine.current.sessions.get(sessionId)!.turns.at(-1)!.id
  await fixture.send({ type: 'thread.turn.complete', sessionId, turnId, tokensIn: 1, tokensOut: 1, cost: 0 }, Date.now())
  await page.reload()
  await page.waitForLoadState('load')
  await until('done', 'Animated map')

  // Beside the sidebar on a tablet, a busy host's badge leaves the thread title readable.
  await page.goto(fixture.base + href('Rain alerts'))
  await page.setViewportSize({ width: 820, height: 900 })
  const title = await page.locator('[data-workspace-title-text]').evaluate((text) => {
    const badge = text.closest('[data-workspace-header]')!.querySelector<HTMLElement>('[data-host-health-pill]')!
    badge.hidden = false
    badge.lastElementChild!.textContent = 'CPU busy'
    return { badge: badge.offsetWidth, cut: text.scrollWidth - text.clientWidth, width: text.clientWidth }
  })
  assert.ok(title.badge > 0 && title.width > 0 && title.cut <= 0, `The title is cut off: ${JSON.stringify(title)}`)
  await page.setViewportSize({ width: 1280, height: 900 })

  // Send and go on skips the working threads below, so the last thread leads to a new draft.
  const last = (await titles('read')).at(-1)!
  assert.ok((await titles('working')).length > 0)
  await page.goto(fixture.base + last)
  await page.waitForFunction(() => document.documentElement.dataset.harnessKeyboard === 'ready')
  await page.locator('[data-composer][data-session-online="true"]').waitFor()
  await page.locator('[data-thread-working]').first().waitFor()
  assert.equal((await titles('read')).at(-1), last)
  await page.getByRole('textbox', { name: 'Message' }).fill('Reply and move on')
  await page.getByRole('textbox', { name: 'Message' }).press('Control+Enter')
  await page.waitForURL(url => url.pathname !== last)
  assert.ok(new URL(page.url()).searchParams.get('draft'), `Went to ${page.url()}`)

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual(errors, [])
  console.log('Sidebar drive passed.')
}
finally {
  await browser.close()
  fixture.close()
}
process.exit(0)
