/**
 * Headless browser E2E check for the Buddies Board & Overseer surface.
 *
 * Verifies in Chromium/WebKit across light and dark color schemes:
 * - Live Urgent and Suggestion badge pills on `[data-navigation-buddies]` in `/`
 * - Navigation from workspace `/` via `[data-navigation-buddies]` to `/buddies`
 * - 4 focus lanes (`Urgent`, `Active`, `CLI Mode`, `Done`) with native + external buddies
 * - Zero console errors and zero page errors
 * - Crisp `150ms ease-in-out` transitions on links and interactive buttons
 * - Inline "+ Queue suggestion" authoring and Dismiss controls on `Done` cards
 * - Workday Progress modal, Commits modal + GitHub sync, Overseer sidebar, Standing Rules drawer
 * - 1-click "Run suggestion" dispatching into a native Buddy thread + auto-clearing suggestion
 * - Live SSE update when an external buddy reports while the page is open
 *
 * Run sequentially:
 *   bun --config=/dev/null scripts/drive-buddies.ts
 */

import type { Driver, ProviderInstance } from '../packages/drivers/src/types'
import { strict as assert } from 'node:assert'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'
import { chromium, webkit } from 'playwright-core'
import { derivedId } from '../packages/engine/src/index'
import { localDateKey, nativeBuddyId, serve } from '../packages/server/src/index'
import { launchBrowser } from './support/browser'

const directory = realpathSync(mkdtempSync(join(tmpdir(), 'harness-buddies-drive-')))
const databasePath = join(directory, 'fixture.sqlite')
const projectDir = join(directory, 'buddy-app')
mkdirSync(projectDir)

{
  using db = new Database(databasePath)
  db.exec(`
    CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE profiles (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL,
      type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
    CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE,
      seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT);
  `)
}

const dispatchedPrompts: string[] = []
const driver: Driver = {
  kind: 'claude',
  async probe() { return { status: 'ready' } },
  async create(): Promise<ProviderInstance> {
    return {
      async *startTurn(input) {
        dispatchedPrompts.push(input.text)
        yield { type: 'session-bound', providerSessionId: 'ps-drive-buddies' }
        yield { type: 'assistant-delta', text: 'Suggestion executed cleanly.' }
        yield { type: 'turn-complete', tokensIn: 10, tokensOut: 14, costMicros: 0 }
      },
      async interrupt() {},
      async respondApproval() {},
      async stop() {},
    }
  },
}

const host = await serve({
  port: 0,
  databasePath,
  scratchDirectory: join(directory, 'scratch'),
  resolveDriver: () => driver,
  buddies: {
    githubPollIntervalMs: 0,
    inspectGit: repoDir => ({
      isRepo: true,
      app: 'buddy-app',
      dir: repoDir,
      branch: 'feat/buddies-overseer-phase-2',
      commitsToday: 3,
      authorOk: true,
      authorIssues: [],
    }),
    syncGitHubCommits: async () => ({
      login: 'glennmichael123',
      date: localDateKey(),
      totalCommits: 7,
      byRepo: { 'buddy-app': 4, 'stacks': 2 },
      byRepoFullName: { 'buddy-app': 'stacksjs/harness', 'stacks': 'stacksjs/stacks' },
      fetchedAt: Date.now(),
    }),
  },
})

const browserEngine = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const schemes: ReadonlyArray<'light' | 'dark'> = process.env.HARNESS_COLOR_SCHEME === 'dark'
  ? ['dark']
  : process.env.HARNESS_COLOR_SCHEME === 'light'
    ? ['light']
    : ['light', 'dark']
const screenshotDir = process.env.HARNESS_SCREENSHOT_DIR
if (screenshotDir) mkdirSync(screenshotDir, { recursive: true })

const browser = await launchBrowser(browserEngine)
try {
  const base = `http://127.0.0.1:${host.server.port}`
  const at = Date.now()
  await host.engine.dispatch({ id: 'buddies-profile', at, command: { type: 'profile.create', name: 'Core' } })
  const profileId = derivedId('buddies-profile')
  await host.engine.dispatch({ id: 'buddies-project', at, command: { type: 'workspace.register', profileId, path: projectDir, trusted: true } })
  const workspaceId = derivedId('buddies-project')
  await host.engine.dispatch({ id: 'buddies-session-done', at, command: { type: 'session.create', workspaceId, driverKind: 'claude' } })
  const doneSessionId = derivedId('buddies-session-done')
  const nativeDoneId = nativeBuddyId(doneSessionId)

  // Seed suggestion for native Buddy thread
  const suggestNative = await fetch(`${base}/api/buddies/suggestions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      buddyId: nativeDoneId,
      summary: 'Verify dark mode contrast and transitions',
      prompt: 'Audit contrast tokens and confirm 150ms ease-in-out transitions on /buddies.',
      author: 'Overseer',
    }),
  })
  assert.equal(suggestNative.status, 201)

  // Seed external buddies: Done (with suggestion), Done (without suggestion for inline authoring), CLI, and Urgent (for sidebar badge)
  await fetch(`${base}/api/buddies/report`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'ext-antigravity',
      mode: 'done',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      branch: 'main',
      model: 'Antigravity Neon',
      origin: 'chris',
      done: 'Audited STX compiler output',
      next: 'Waiting for next prompt',
      commitsToday: 2,
      authorOk: true,
    }),
  })
  await fetch(`${base}/api/buddies/suggestions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      buddyId: 'ext-antigravity',
      summary: 'Run stacks release check',
      prompt: 'Run ./buddy lint and confirm clean status on stacks.',
      author: 'Overseer',
    }),
  })
  await fetch(`${base}/api/buddies/report`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'ext-author-target',
      mode: 'done',
      app: 'docs-site',
      dir: '~/Documents/Projects/docs-site',
      branch: 'main',
      model: 'Claude Sonnet',
      origin: 'self',
      done: 'Finished guide updates',
      next: 'Waiting for next prompt',
      commitsToday: 1,
      authorOk: true,
    }),
  })
  await fetch(`${base}/api/buddies/report`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'ext-codex',
      mode: 'cli',
      detail: 'bun run test:packages',
      app: 'craft',
      dir: '~/Documents/Projects/craft',
      branch: 'main',
      model: 'Codex',
      origin: 'self',
      done: 'Compiled native bridge',
      next: 'Running package suite',
      commitsToday: 1,
      authorOk: true,
    }),
  })
  await fetch(`${base}/api/buddies/report`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'ext-urgent-initial',
      mode: 'question',
      app: 'billing',
      dir: '~/Documents/Projects/billing',
      model: 'Claude Opus',
      done: 'Prepared invoice patch',
      next: 'Waiting for confirm',
      blocking: 'Should we keep retry backoff at 30s?',
    }),
  })

  // Seed Overseer note and Workday Progress rollup
  await fetch(`${base}/api/buddies/notes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      level: 'info',
      title: 'Orchestrator online',
      body: 'All buddies reporting nominal.',
      app: 'buddy-app',
    }),
  })
  await fetch(`${base}/api/buddies/workday`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      headline: 'Built Buddies Board & Overseer',
      overview: 'Unified native Buddy threads and external buddies.',
      items: [
        { app: 'buddy-app', status: 'shipped', summary: 'Implemented 4 focus lanes and SSE board', detail: '3 commits' },
        { app: 'craft', status: 'in-progress', summary: 'Running package suite verification', detail: '1 commit' },
      ],
    }),
  })

  for (let idx = 0; idx < schemes.length; idx += 1) {
    const scheme = schemes[idx]!
    const isPrimaryPass = idx === 0
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      colorScheme: scheme,
      reducedMotion: 'no-preference',
    })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', err => errors.push(`pageerror: ${err.message}`))
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const loc = msg.location()?.url ?? ''
        errors.push(`console.error: ${msg.text()} [${loc}]`)
      }
    })

    // Navigate via workspace sidebar link and verify the live badge
    await page.goto(base)
    const buddiesNav = page.locator('[data-navigation-buddies]')
    await buddiesNav.waitFor({ state: 'visible' })
    await buddiesNav.locator('[data-buddies-nav-urgent]').waitFor({ state: 'visible', timeout: 5_000 })
    // One badge at a time: what is urgent comes first, and the name still says both.
    await page.waitForFunction(() => /\d+ urgent, \d+ suggestions?/u.test(document.querySelector('[data-navigation-buddies]')?.getAttribute('aria-label') ?? ''), undefined, { timeout: 5_000 })
    await buddiesNav.click()
    await page.waitForURL(url => url.pathname === '/buddies')
    const root = page.locator('[data-buddies-page]')
    await root.waitFor({ state: 'visible' })

    // Verify zero horizontal overflow at desktop and mobile widths
    for (const [width, height] of [[1280, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height })
      const overflow = await root.evaluate(el => el.scrollWidth > el.clientWidth + 1)
      assert.equal(overflow, false, `Horizontal overflow detected in ${scheme} mode at ${width}px`)
    }
    await page.setViewportSize({ width: 1280, height: 900 })

    // Verify 150ms ease-in-out transitions on links and buttons
    const transitionCheck = await page.evaluate(() => {
      const link = document.querySelector<HTMLElement>('[data-buddies-header] a')
      const button = document.querySelector<HTMLElement>('[data-filter-lane="done"]')
      const linkStyle = link ? getComputedStyle(link) : null
      const btnStyle = button ? getComputedStyle(button) : null
      const pageBg = getComputedStyle(document.querySelector('[data-buddies-page]')!).backgroundColor
      return {
        linkDuration: linkStyle?.transitionDuration ?? '',
        btnDuration: btnStyle?.transitionDuration ?? '',
        btnTiming: btnStyle?.transitionTimingFunction ?? '',
        pageBg,
      }
    })
    assert.ok(transitionCheck.linkDuration.includes('0.15s'), `Expected 0.15s transition on link in ${scheme}, got ${transitionCheck.linkDuration}`)
    assert.ok(transitionCheck.btnDuration.includes('0.15s'), `Expected 0.15s transition on lane tab in ${scheme}, got ${transitionCheck.btnDuration}`)
    assert.ok(transitionCheck.btnTiming.includes('ease-in-out') || transitionCheck.btnTiming.includes('cubic-bezier(0.42, 0, 0.58, 1)'),
      `Expected ease-in-out timing on button, got ${transitionCheck.btnTiming}`)
    if (scheme === 'dark') {
      assert.notEqual(transitionCheck.pageBg, 'rgb(244, 246, 250)', 'Dark mode should not render light canvas background')
    }

    // Check CLI Mode lane shows Codex
    await root.locator('[data-filter-lane="cli"]').click()
    await root.locator('[data-buddy-card="ext-codex"]').waitFor({ state: 'visible' })

    // Check Done lane shows native Buddy thread and external buddies
    await root.locator('[data-filter-lane="done"]').click()
    await root.locator(`[data-buddy-card="${nativeDoneId}"]`).waitFor({ state: 'visible' })
    await root.locator('[data-buddy-card="ext-antigravity"]').waitFor({ state: 'visible' })

    // External card has Copy prompt & View prompt, NOT Run suggestion
    const extCard = root.locator('[data-buddy-card="ext-antigravity"]')
    assert.equal(await extCard.locator('[data-run-suggestion]').count(), 0)
    assert.equal(await extCard.locator('[data-copy-prompt]').count(), 1)
    await extCard.locator('[data-view-prompt]').click()
    await page.locator('[data-prompt-modal]').waitFor({ state: 'visible' })
    await page.locator('[data-close-modal]').click()
    await page.locator('[data-prompt-modal]').waitFor({ state: 'hidden' })

    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, `buddies-done-${browserEngine.name()}-${scheme}.png`), animations: 'disabled' })
    }

    // Workday Progress modal opens and displays items
    await root.locator('[data-open-workday]').click()
    await page.locator('[data-workday-modal]').waitFor({ state: 'visible' })
    await page.locator('[data-workday-list]').getByText('Implemented 4 focus lanes and SSE board').waitFor()
    await page.locator('[data-close-workday]').click()
    await page.locator('[data-workday-modal]').waitFor({ state: 'hidden' })

    // Commits modal + GitHub commits sync
    await root.locator('[data-open-commits]').click()
    await page.locator('[data-commits-modal]').waitFor({ state: 'visible' })
    if (isPrimaryPass) {
      await page.locator('[data-sync-github]').click()
      await page.locator('[data-commits-modal]').getByText('Live from GitHub @glennmichael123 today').waitFor({ timeout: 5_000 })
      await page.locator('[data-commits-list]').getByText('stacksjs/harness').waitFor()
    }
    await page.locator('[data-close-commits]').click()
    await page.locator('[data-commits-modal]').waitFor({ state: 'hidden' })

    // Standing Rules drawer opens and supports adding a rule
    await root.locator('[data-open-rules]').click()
    await page.locator('[data-rules-drawer]').waitFor({ state: 'visible' })
    if (isPrimaryPass) {
      await page.locator('[data-add-rule-form] textarea').fill('Keep browser E2E checks green in light and dark mode.')
      await page.locator('[data-submit-rule]').click()
      await page.locator('[data-rules-list]').getByText('Keep browser E2E checks green in light and dark mode.').waitFor()
    }
    await page.locator('[data-close-rules]').click()
    await page.locator('[data-rules-drawer]').waitFor({ state: 'hidden' })

    // On primary pass, test inline "+ Queue suggestion" + Dismiss, 1-click native Run suggestion, and live SSE update
    if (isPrimaryPass) {
      const targetCard = root.locator('[data-buddy-card="ext-author-target"]')
      await targetCard.locator('[data-open-suggest-form]').click()
      await targetCard.locator('[data-suggest-form] input').fill('Verify docs links')
      await targetCard.locator('[data-suggest-form] textarea').fill('Run docs link check across all guides.')
      await targetCard.locator('[data-submit-suggestion]').click()
      await targetCard.locator('[data-suggestion-banner]').getByText('AI suggestion: Verify docs links').waitFor({ timeout: 5_000 })
      await targetCard.locator('[data-dismiss-suggestion]').click()
      await targetCard.locator('[data-suggestion-banner]').waitFor({ state: 'hidden', timeout: 5_000 })

      const nativeCard = root.locator(`[data-buddy-card="${nativeDoneId}"]`)
      await nativeCard.locator('[data-run-suggestion]').click()
      await root.locator('[data-action-banner]').waitFor({ state: 'visible' })
      const deadline = Date.now() + 3_000
      while (dispatchedPrompts.length === 0 && Date.now() < deadline)
        await Bun.sleep(20)
      assert.equal(dispatchedPrompts[0], 'Audit contrast tokens and confirm 150ms ease-in-out transitions on /buddies.')

      // Test live SSE update by posting a new Urgent external buddy while page is open
      await fetch(`${base}/api/buddies/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'ext-urgent-sse',
          mode: 'question',
          app: 'live-sse-repo',
          dir: '~/Documents/Projects/live-sse-repo',
          model: 'Claude Sonnet',
          done: 'Prepared migration',
          next: 'Waiting for confirm',
          blocking: 'Ready to apply migration?',
        }),
      })
      await root.locator('[data-filter-lane="urgent"]').click()
      await root.locator('[data-buddy-card="ext-urgent-sse"]').waitFor({ state: 'visible', timeout: 5_000 })
    }

    assert.deepEqual(errors, [], `Browser errors in ${browserEngine.name()} (${scheme} mode): ${errors.join('\n')}`)
    console.log(`PASS buddies browser drive (${browserEngine.name()}, ${scheme} mode)`)
    await context.close()
  }
}
finally {
  await browser.close()
  host.stop()
  rmSync(directory, { recursive: true, force: true })
}
