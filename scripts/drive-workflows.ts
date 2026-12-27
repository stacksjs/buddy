import type { ProviderEvent } from '@harness/drivers'
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { release, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Database } from 'bun:sqlite'
import { derivedId } from '../packages/engine/src/index'
import { serve } from '../packages/server/src/server'
import { fixtureGitHubCli } from '../packages/server/test/fixtures/github-cli'
import { chromium, webkit } from 'playwright-core'
import { launchBrowser } from './support/browser'

const directory = mkdtempSync(join(tmpdir(), 'harness-workflow-drive-'))
const destination = process.env.HARNESS_SCREENSHOT_DIR
const browserType = process.env.HARNESS_BROWSER === 'webkit' ? webkit : chromium
const appearance = process.env.HARNESS_COLOR_SCHEME === 'dark' ? 'dark' : 'light'
const fixtureClock = Date.parse('2026-11-28T12:00:00Z')
const originalNow = Date.now
let fixtureTime = fixtureClock
Date.now = () => fixtureTime
const captures: { name: string, width: number, height: number }[] = []
const dimensions = [[1440, 900], [1280, 800], [1024, 768], [820, 1180], [390, 844], [360, 800]] as const
const repository = 'fixture/workflow'
const title = 'Review recovery for changes in the production draft handoff workflow'
const databasePath = join(directory, 'fixture.sqlite')
const project = join(directory, 'workbench')
const gate = join(directory, 'allow-review')
const cleanupGate = join(directory, 'allow-cleanup')
const cleanupWork = join(directory, 'cleanup-body')
const autoGate = join(directory, 'allow-recovery')
const autoWork = join(directory, 'recovery-work')
const definition = join(directory, 'review.ts')
const agentGate = join(directory, 'open-agent-gate')
const profile = String(derivedId('workflow-ui-profile'))
mkdirSync(project)
for (const args of [['init', '-qb', 'main'], ['remote', 'add', 'origin', 'https://github.com/' + repository]]) {
  const command = Bun.spawnSync(['git', ...args], { cwd: project })
  assert.ok(command.success, command.stderr.toString())
}
const cli = fixtureGitHubCli(directory, { [repository]: { bare: join(project, '.git') } })
const fixture = JSON.parse(readFileSync(cli.state, 'utf8'))
fixture.issueCreate = { push: true, writes: [] }
writeFileSync(cli.state, JSON.stringify(fixture))
const PATH = process.env.PATH
process.env.PATH = [cli.bin, PATH].join(delimiter)
writeFileSync(definition, `
  import { appendFileSync, existsSync } from 'node:fs'
  const review = { name: 'review-changes', version: 1, async run(input, { title, step }) {
    title(input.title)
    const issue = await step('File issue', ({ issues }) => issues.create({ project: 'workbench', title: 'Review fixture draft', body: 'Recheck **draft** recovery.' }))
    await step('Review fixture', async () => {
      if (!existsSync(${JSON.stringify(gate)})) throw new Error('Waiting for a reviewer')
      await Bun.sleep(3500)
      return { verified: true }
    })
    return { issue: issue.url, reviewed: true }
  }}
  const delayed = { name: 'wait-for-review', version: 1, async run(input, { title, step }) {
    title(input.title)
    return step('Wait for review', async ({ signal }) => {
      while (!signal.aborted) await Bun.sleep(20)
      signal.throwIfAborted()
    })
  }}
  const scheduled = {
    name: 'check-drafts', version: 1,
    schedules: [
      { id: 'draft-check', profile: ${profile}, everyMs: 60000 },
      { id: 'weekday-check', profile: ${profile}, timeOfDay: '09:30', weekdays: [1, 2, 3, 4, 5], enabled: false },
    ],
    async run(tick, { title, step }) {
      title('Check draft integrity')
      return step('Inspect draft', () => tick)
    },
  }
  const webhook = {
    name: 'receive-draft', version: 1, webhooks: [{ name: 'draft-intake', profile: ${profile} }],
    async run(request, { title, step }) {
      title('Inspect draft delivery')
      return step('Record arrival', () => ({ accepted: request.method === 'POST' }))
    },
  }
  const tracker = {
    name: 'triage-drafts', version: 1, trackerTriggers: [
      { id: 'draft-issues', profile: ${profile}, project: 'workbench', kind: 'issue', labels: ['draft-fixture'] },
    ],
    async run(issue, { title, step }) {
      title('Triage the new draft issue')
      return step('Record source', () => ({ source: issue.displayKey, state: issue.state }))
    },
  }
  const question = {
    name: 'draft-decision', version: 1,
    async run(input, { title, step, ask }) {
      title('Approve the draft update')
      await step('Prepare draft', () => ({ ready: true }))
      const answer = await ask('draft-review', {
        title: 'Apply the prepared draft changes?',
        choices: ['Apply changes', 'Keep draft'],
        data: 'The draft and review notes are ready. Choose whether to apply the update.',
        timeoutMs: 3_600_000,
      })
      return step('Record decision', () => answer)
    },
  }
  const child = { name: 'verify-draft', version: 1, async run(input, { title, ask }) {
    title(typeof input === 'object' ? input.title : 'Verify the draft and review the linked approval before handing off')
    return await ask('check', { title: 'Is the draft ready?', choices: ['Ready', 'Hold'], data: input })
  } }
  const parent = { name: 'publish-draft', version: 1, async run(input, { title, invoke, step }) {
    title('Publish the verified draft')
    await step('Prepare input', () => 'Use the latest review notes.')
    if (input.title === 'Parallel review') {
      return Promise.all([
        invoke('Draft A', child, { title: 'Review draft A' }),
        invoke('Draft B', child, { title: 'Review draft B' }),
      ])
    }
    return invoke('Verify draft', child, 'Use the latest review notes.')
  } }
  const skipped = { name: 'skip-draft', version: 1, run(input, { title, skip }) {
    title('Already reviewed draft')
    return skip('The draft was already reviewed.')
  } }
  const cleanup = {
    name: 'cleanup-draft', version: 1,
    async run(input, { title, step }) {
      title('Preserve the completed draft while its final cleanup retries')
      appendFileSync(${JSON.stringify(cleanupWork)}, 'prepared\\n')
      return step('Prepare draft', () => ({ prepared: true }))
    },
    onEnd() {
      if (!existsSync(${JSON.stringify(cleanupGate)})) throw new Error('The cleanup fixture is waiting for input.')
    },
  }
  const auto = {
    name: 'recover-draft', version: 1, resumeAfterMs: [5000],
    async run(input, { title, step }) {
      title('Recover a draft after its dependency becomes available')
      await step('Prepare draft', () => appendFileSync(${JSON.stringify(autoWork)}, 'prepared\\n'))
      return step('Check dependency', () => {
        if (!existsSync(${JSON.stringify(autoGate)})) throw new Error('Fixture dependency is down.')
        return { recovered: true }
      })
    },
  }
  const held = {
    name: 'hold-draft', version: 1, resumeAfterMs: [],
    run(input, { step }) { return step('Check dependency', () => { throw new Error('Wait for the operator.') }) },
  }
  const retry = {
    name: 'retry-checks', version: 1,
    async run(input, { title, step }) {
      title(input.title)
      await step('Prepare draft', () => ({ ready: true }))
      const result = await step.try('Read optional checks', {
        retry: { times: 3, schedule: ({ state }) => state ? null : { after: '4 seconds', state: { tried: true } } },
      }, () => {
        throw new Error('Checks are temporarily unavailable.')
      })
      return { summary: result.outcome === 'failed' ? 'Continue with the existing draft' : result.value }
    },
  }
  const sleep = {
    name: 'let-checks-settle', version: 1,
    async run(input, { title, step, sleep }) {
      title(input.title)
      await step('Prepare draft', () => ({ ready: true }))
      await sleep('Let the checks settle', '5 seconds')
      return step('Read status', () => ({ settled: true }))
    },
  }
  const agent = {
    name: 'check-draft-with-agent', version: 1,
    async run(input, { title, agent }) {
      title(input.title)
      const result = await agent('Inspect draft quality', {
        brief: 'Inspect the draft fixture.', project: 'workbench', driver: 'codex',
        returns: { type: 'object', properties: { ready: { const: true } }, required: ['ready'] },
      })
      await agent('Confirm related notes', { brief: 'Check the notes fixture.', project: 'workbench', driver: 'codex' })
      return result.value
    },
  }
  export default [review, delayed, scheduled, webhook, tracker, question, parent, child, skipped, cleanup, auto, held, retry, sleep, agent]
`)
{
  using db = new Database(databasePath)
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
}
const host = await serve({
  port: 0, workflowDirectory: definition, databasePath,
  resolveDriver: kind => kind === 'codex' ? {
    kind,
    async probe() { return { status: 'ready' } },
    async create() {
      let stopped = false
      const followUpApproval = Promise.withResolvers<boolean>()
      return {
        async *startTurn({ text }): AsyncIterable<ProviderEvent> {
          if (text.startsWith('Inspect')) {
            yield { type: 'assistant-delta', text: 'Checking the latest draft.' }
            while (!existsSync(agentGate) && !stopped) await Bun.sleep(30)
            if (stopped) return
          }
          if (text === 'Review the fixture again.') {
            yield { type: 'approval-request', requestId: 'fixture-transcript-approval', toolName: 'Read', args: { path: 'notes.txt' } }
            const allowed = await followUpApproval.promise
            if (stopped) return
            yield { type: 'assistant-delta', text: allowed ? 'The follow-up is recorded.' : 'The review was denied.' }
            yield { type: 'turn-complete', tokensIn: 2, tokensOut: 2, costMicros: 0 }
            return
          }
          const reply = text.startsWith('Inspect') ? ' The draft is ready.'
            : text.startsWith('Check the notes') ? 'The notes are in order.' : '{"ready":true}'
          yield { type: 'assistant-delta', text: reply }
          yield { type: 'turn-complete', tokensIn: 2, tokensOut: 2, costMicros: 0 }
        },
        async interrupt() { stopped = true; followUpApproval.resolve(false) },
        async respondApproval(id, allowed) {
          if (id === 'fixture-transcript-approval') followUpApproval.resolve(allowed)
        },
        async stop() { stopped = true; followUpApproval.resolve(false) },
      }
    },
  } : null,
})
const base = 'http://127.0.0.1:' + host.server.port
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
try {
  const dispatch = (id: string, command: Parameters<typeof host.engine.dispatch>[0]['command']) => host.engine.dispatch({ id, at: 1, command })
  await dispatch('workflow-ui-profile', { type: 'profile.create', name: 'Fixture workspace' })
  await dispatch('workflow-ui-other', { type: 'profile.create', name: 'Other workspace' })
  await dispatch('workflow-ui-project', { type: 'workspace.add', profileId: Number(profile), path: project })
  await dispatch('workflow-ui-trust', { type: 'workspace.trust', workspaceId: derivedId('workflow-ui-project'), trusted: true })
  const query = (extra: Record<string, string> = {}) => new URLSearchParams({ profile, ...extra })
  const start = (workflow: string, key: string, name: string) => fetch(base + '/workflows/start?' + query(), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ workflow, key, payload: { title: name } }),
  }).then(async response => {
    assert.equal(response.status, 202)
    return (await response.json()).run.runId as string
  })
  const paused = await start('review-changes', 'review-a', title)
  fixtureTime += 1000
  const running = await start('wait-for-review', 'review-b', 'Await input from a reviewer')
  const wait = async (id: string, status: string) => {
    const deadline = performance.now() + 12_000
    while (performance.now() < deadline) {
      const result = await fetch(base + '/workflows/run?' + query({ id })).then(response => response.json())
      if (result.run.status === status && result.steps.length) return result
      await Bun.sleep(60)
    }
    const latest = await fetch(base + '/workflows/run?' + query({ id })).then(response => response.json())
    throw new Error('Run did not reach ' + status + ': ' + JSON.stringify({ run: latest.run, steps: latest.steps }))
  }
  await wait(paused, 'paused')
  await wait(running, 'running')

  browser = await launchBrowser(browserType)
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: appearance, reducedMotion: 'reduce' })
  page.setDefaultTimeout(20_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const capture = async (name: string) => {
    if (!destination) return
    mkdirSync(destination, { recursive: true })
    const size = page.viewportSize()
    assert.ok(size)
    const filename = 'workflows-' + browserType.name() + '-' + appearance + '-' + name + '-' + size.width + 'x' + size.height + '.png'
    await page.screenshot({ path: join(destination, filename), animations: 'disabled', caret: 'hide' })
    captures.push({ name: filename, ...size })
  }
  const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), page.viewportSize()?.width)

  await page.goto(base + '/?' + query())
  await page.getByRole('link', { name: 'Workflows', exact: true }).click()
  await page.getByRole('heading', { name: title, exact: true }).waitFor()
  await page.getByRole('link', { name: 'Issue #101', exact: true }).waitFor()
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    if (width < 720) {
      assert.ok((await page.getByLabel('Profile', { exact: true }).boundingBox())!.height >= 44)
      assert.ok((await page.getByRole('link', { name: 'Workspace', exact: true }).boundingBox())!.width >= 44)
      await capture('phone-list')
      await page.locator('[data-workflow-row]').filter({ hasText: title }).click()
      await page.getByRole('heading', { name: title, exact: true }).waitFor()
    }
    const resume = page.getByRole('button', { name: 'Resume', exact: true })
    const box = await resume.boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= width)
    await capture('paused')
    if (width < 720) await page.getByRole('link', { name: 'Back to runs', exact: true }).click()
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  const issue = page.getByRole('link', { name: 'Issue #101', exact: true })
  const issueAddress = new URL((await issue.getAttribute('href')) ?? '', base)
  assert.equal(issueAddress.pathname, '/issues')
  assert.equal(issueAddress.searchParams.get('selected'), repository)
  await page.getByRole('button', { name: 'Resume', exact: true }).waitFor()
  writeFileSync(gate, '')
  await page.getByRole('button', { name: 'Resume', exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'Run resumed.' }).waitFor()
  const originalUrl = page.url()
  const completedStep = page.locator('[data-workflow-step-card]').filter({ hasText: 'File issue' })
  await completedStep.locator('summary').click()
  await page.getByLabel('Saved step result').filter({ hasText: '"key": "101"' }).waitFor()
  await page.locator('[data-workflow-run-meta]').getByText('Completed', { exact: true }).waitFor()
  assert.equal(page.url(), originalUrl)
  assert.equal(await completedStep.evaluate(element => element.hasAttribute('open')), true)
  assert.equal(await completedStep.getByRole('link', { name: 'Issue #101', exact: true }).getAttribute('href'), issueAddress.pathname + issueAddress.search)
  await capture('completed')

  await page.getByRole('link', { name: /^Running/ }).click()
  await page.getByRole('heading', { name: 'Await input from a reviewer', exact: true }).waitFor()
  const opener = page.getByRole('button', { name: 'Cancel run', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Cancel this run?' })
  await opener.click()
  await dialog.waitFor()
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Keep running')
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement?.closest('dialog')?.open), true)
  await capture('cancel')
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await opener.evaluate(element => element.ownerDocument.activeElement === element), true)
  await opener.click()
  await dialog.getByRole('button', { name: 'Cancel run', exact: true }).click()
  await page.locator('[data-workflow-run-meta]').getByText('Cancelled', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Definitions', exact: true }).click()
  await page.getByRole('heading', { name: 'Definitions', exact: true }).waitFor()
  await page.getByText('review-changes', { exact: true }).waitFor()
  const schedules = page.getByRole('list', { name: 'Schedules' })
  await schedules.getByText('Every 1 minute', { exact: true }).waitFor()
  await schedules.getByText(/Mon, Tue, Wed, Thu, Fri at 09:30/u).waitFor()
  await schedules.getByText('Off in the workflow file', { exact: true }).waitFor()
  // The page names the file the host loaded and reads it back on request.
  const definitions = page.locator('[data-workflow-definitions] > li').filter({ hasText: 'check-drafts' })
  await definitions.locator('[data-workflow-definition-file]').getByText('review.ts', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-workflow-definition-source]').count(), 0)
  await page.getByRole('link', { name: 'Show the source of check-drafts' }).click()
  const loadedSource = definitions.locator('[data-workflow-definition-source]')
  await loadedSource.waitFor()
  assert.ok((await loadedSource.inputValue()).includes('Check draft integrity'), 'Loaded source shown')
  await definitions.locator('[data-workflow-definition-revision]').getByText(/takes effect when the host restarts/u).waitFor()
  // Only the definition that was asked for opens.
  assert.equal(await page.locator('[data-workflow-definition-source]').count(), 1)
  await noOverflow()
  await capture('definitions-source')
  await page.getByRole('link', { name: 'Hide the source of check-drafts' }).click()
  await loadedSource.waitFor({ state: 'detached' })
  assert.equal(await schedules.locator('time').getAttribute('datetime'), '2026-11-28T12:01:00.000Z')
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('definitions')
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole('link', { name: 'Start run', exact: true }).click()
  await page.getByLabel('Workflow', { exact: true }).selectOption('review-changes')
  await page.getByLabel('Start key').fill('review-a')
  await page.getByLabel('Input (JSON)').fill('{bad')
  await page.getByRole('button', { name: 'Start run', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: 'Enter valid JSON' }).waitFor()
  assert.equal(await page.getByLabel('Start key').inputValue(), 'review-a')
  assert.equal(await page.getByLabel('Input (JSON)').inputValue(), '{bad')
  await capture('invalid-input')
  await page.getByLabel('Input (JSON)').fill('{}')
  await page.getByRole('button', { name: 'Start run', exact: true }).click()
  await page.getByRole('status').filter({ hasText: 'already has a run' }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('run'), paused)
  await page.getByRole('link', { name: 'Issue #101', exact: true }).click()
  await page.getByRole('heading', { name: 'Review fixture draft', exact: true }).waitFor()
  await page.goBack()
  await page.getByLabel('Profile', { exact: true }).selectOption({ label: 'Other workspace' })
  await page.getByText('Nothing is running.', { exact: true }).waitFor()
  await page.getByRole('link', { name: /^All/ }).click()
  await page.getByText('No runs yet.', { exact: true }).waitFor()
  await capture('empty-profile')
  await page.getByRole('link', { name: 'Definitions', exact: true }).click()
  assert.equal(await page.getByRole('list', { name: 'Schedules' }).count(), 0)
  const state = JSON.parse(readFileSync(cli.state, 'utf8'))
  const source = {
    number: 202, state: 'closed', title: 'Draft queue update',
    html_url: 'https://github.com/' + repository + '/issues/202', body: 'Send this issue to triage.',
    created_at: '2026-11-28T12:00:30.000Z', updated_at: '2026-11-28T12:00:50.000Z',
    user: { login: 'fixture-user' }, labels: [{ name: 'draft-fixture', color: '3377bb' }],
  }
  state.issues[repository].push(source)
  writeFileSync(cli.state, JSON.stringify(state))
  fixtureTime = fixtureClock + 65_000
  const deadline = performance.now() + 8000
  let scheduledId
  while (!scheduledId && performance.now() < deadline) {
    const data = await fetch(base + '/workflows?' + query()).then(response => response.json())
    scheduledId = data.runs.find((run: any) => run.schedule?.id === 'draft-check' && run.status === 'completed')?.runId
    if (!scheduledId) await Bun.sleep(100)
  }
  assert.ok(scheduledId, 'Scheduled workflow completed')
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: scheduledId }))
  await page.getByRole('heading', { name: 'Check draft integrity', exact: true }).waitFor()
  await page.locator('[data-workflow-scheduled]').getByText('draft-check', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-workflow-scheduled] time').getAttribute('datetime'), '2026-11-28T12:01:00.000Z')
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    if (width === 1440 || width === 390) await capture('scheduled')
  }

  fixtureTime += 1000
  const { hooks } = await fetch(base + '/workflows/hooks?' + query()).then(response => response.json())
  assert.equal(hooks.length, 1)
  const delivery = await fetch(new URL(hooks[0].path, base), { method: 'POST', headers: { 'x-github-delivery': 'draft-fixture' } })
  assert.equal(delivery.status, 202)
  const { runId: webhookRun } = await delivery.json()
  await wait(webhookRun, 'completed')
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: webhookRun }))
  await page.getByRole('heading', { name: 'Inspect draft delivery', exact: true }).waitFor()
  await page.locator('[data-workflow-webhook]').getByText('draft-intake', { exact: true }).waitFor()
  assert.ok(!(await page.content()).includes(hooks[0].path))
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('webhook')
  }

  const trackerExpiry = performance.now() + 8000
  let trackerRun
  while (!trackerRun && performance.now() < trackerExpiry) {
    const data = await fetch(base + '/workflows?' + query()).then(response => response.json())
    trackerRun = data.runs.find((run: any) => run.tracker?.id === 'draft-issues' && run.status === 'completed')?.runId
    if (!trackerRun) await Bun.sleep(100)
  }
  assert.ok(trackerRun, 'Issue trigger completed')
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: trackerRun }))
  await page.getByRole('heading', { name: 'Triage the new draft issue', exact: true }).waitFor()
  const sourceLink = page.getByRole('link', { name: 'Issue #202', exact: true })
  await sourceLink.waitFor()
  await page.locator('[data-workflow-tracker-source]').getByText('Draft queue update', { exact: true }).waitFor()
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('tracker')
  }
  await sourceLink.click()
  await page.getByRole('heading', { name: 'Draft queue update', exact: true }).waitFor()
  await page.goto(base + '/workflows?' + query({ view: 'workspace', page: 'definitions' }))
  const trackerList = page.getByRole('list', { name: 'Tracker triggers' })
  await trackerList.getByText('Watching', { exact: true }).waitFor()
  await trackerList.getByText('New issue', { exact: true }).waitFor()
  await noOverflow()
  await capture('tracker-definitions')

  // A schedule can be held and released from the page, without editing its file.
  const heldSchedules = page.getByRole('list', { name: 'Schedules' })
  await heldSchedules.getByRole('button', { name: 'Pause schedule draft-check of check-drafts' }).click()
  await heldSchedules.getByText('Paused', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Schedule paused. It will not run until you resume it.')
  assert.equal(await heldSchedules.locator('time').count(), 0)
  await noOverflow()
  await capture('definitions-schedule-paused')
  await heldSchedules.getByRole('button', { name: 'Resume schedule draft-check of check-drafts' }).click()
  await heldSchedules.locator('time').waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Schedule resumed. Its next run is timed from now.')
  assert.equal(await heldSchedules.getByText('Paused', { exact: true }).count(), 0)
  // Releasing times the next run from the release, not from the due time the
  // pause dropped, so the minutes nobody wanted do not all fire at once.
  assert.equal(await heldSchedules.locator('time').getAttribute('datetime'), new Date(fixtureTime + 60_000).toISOString())

  // The file is read each time it is asked for, so an edit made on the host after
  // the load is named as one. What runs is still the revision the host started
  // with, because Bun keeps a module it has resolved and the page says so.
  const loadedText = readFileSync(definition, 'utf8')
  writeFileSync(definition, loadedText + '\n// edited on the host\n')
  await page.getByRole('link', { name: 'Show the source of check-drafts' }).click()
  const sourceState = page.locator('[data-workflow-definition-source-state]')
  await sourceState.waitFor()
  assert.equal(await sourceState.getAttribute('data-workflow-definition-source-state'), 'changed')
  await sourceState.getByText(/restart it to pick the edit up/u).waitFor()
  await noOverflow()
  await capture('definitions-source-changed')
  // Putting the file back settles the notice: no restart is owed after all.
  writeFileSync(definition, loadedText)
  await page.reload()
  await sourceState.waitFor()
  assert.equal(await sourceState.getAttribute('data-workflow-definition-source-state'), 'loaded')
  await page.getByRole('link', { name: 'Hide the source of check-drafts' }).click()
  await page.locator('[data-workflow-definition-source]').waitFor({ state: 'detached' })

  // The source can be edited and written back to the file on the host.
  await page.getByRole('link', { name: 'Show the source of check-drafts' }).click()
  const editor = page.locator('textarea[data-workflow-definition-source]')
  await editor.waitFor()
  await editor.fill(await editor.inputValue() + '\n// saved from the app\n')
  await page.getByRole('button', { name: 'Save the source of check-drafts' }).click()
  await sourceState.waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Saved to the file on the host.')
  assert.ok(readFileSync(definition, 'utf8').includes('// saved from the app'), 'Save reached the file')
  // Saving does not change what runs, so the page asks for a restart.
  assert.equal(await sourceState.getAttribute('data-workflow-definition-source-state'), 'changed')
  await noOverflow()
  await capture('definitions-source-saved')

  // An edit made on the host after the page was handed its baseline is not
  // overwritten by the save: the page is told to reopen and apply it again.
  writeFileSync(definition, readFileSync(definition, 'utf8') + '\n// edited on the host again\n')
  await page.getByRole('button', { name: 'Save the source of check-drafts' }).click()
  await page.locator('[data-workflow-notice]').getByText(/nothing was written/u).waitFor()
  assert.ok(readFileSync(definition, 'utf8').includes('// edited on the host again'), 'Host edit kept')
  await noOverflow()
  await capture('definitions-source-stale')
  // Put the fixture back as the host loaded it.
  writeFileSync(definition, loadedText)
  await page.reload()
  await sourceState.waitFor()
  assert.equal(await sourceState.getAttribute('data-workflow-definition-source-state'), 'loaded')
  await page.getByRole('link', { name: 'Hide the source of check-drafts' }).click()
  await page.locator('[data-workflow-definition-source]').waitFor({ state: 'detached' })

  fixtureTime += 1000
  const questionRun = await start('draft-decision', 'draft-answer', 'Review prompt')
  await wait(questionRun, 'waiting')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: questionRun }))
  const question = page.getByRole('form', { name: 'Apply the prepared draft changes?' })
  await question.getByRole('heading', { name: 'Apply the prepared draft changes?' }).waitFor()
  const approve = question.getByRole('button', { name: 'Apply changes', exact: true })
  await question.getByRole('button', { name: 'Keep draft', exact: true }).waitFor()
  await page.getByRole('link', { name: /^Needs you\s*1$/ }).waitFor({ state: 'attached' })
  assert.equal(await question.locator('time').getAttribute('datetime'), '2026-11-28T13:01:07.000Z')
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    if (width < 720) assert.ok((await approve.boundingBox())!.height >= 44)
    await capture('question')
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await question.getByText('Add a reason', { exact: true }).click()
  const reason = question.getByRole('textbox', { name: 'Reason', exact: true })
  await reason.fill('The draft matches the review notes.')
  const extra = await start('check-drafts', 'check-reason-draft', 'Verify existing data')
  await wait(extra, 'completed')
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  assert.equal(await reason.inputValue(), 'The draft matches the review notes.')
  await capture('question-reason')
  await approve.press('Enter')
  await page.getByRole('status').filter({ hasText: 'Answer recorded.' }).waitFor()
  await page.locator('[data-workflow-run-meta]').getByText('Completed', { exact: true }).waitFor()
  await page.getByLabel('Workflow result').filter({ hasText: 'The draft matches the review notes.' }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('run'), questionRun)
  assert.equal(await question.count(), 0)
  await capture('question-answered')

  fixtureTime += 1000
  const parent = await start('publish-draft', 'parent-draft', 'Publish draft')
  const parentState = await wait(parent, 'waiting')
  const childId = parentState.steps.find((step: any) => step.kind === 'invoke').childRunId
  await wait(childId, 'waiting')
  const parentUrl = base + '/workflows?' + query({ view: 'workspace', run: parent })
  const card = page.locator('[data-workflow-child-card]:visible')
  const openChild = card.getByRole('link', { name: /^Open run Verify the draft/ })
  const goParent = page.getByRole('link', { name: 'Parent run', exact: true })
  const childQuestion = page.getByRole('form', { name: 'Is the draft ready?' })
  await page.goto(parentUrl)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await card.getByText('Needs you', { exact: true }).waitFor()
    await card.getByText('Is the draft ready?', { exact: true }).waitFor()
    if (width >= 1024) {
      const timeline = page.locator('[data-workflow-child-pick]')
      await timeline.press('Enter')
      assert.equal(await timeline.getAttribute('aria-pressed'), 'true')
      assert.ok((await timeline.boundingBox())!.x < (await card.boundingBox())!.x)
    }
    await noOverflow()
    if (width < 720) assert.ok((await openChild.boundingBox())!.height >= 44)
    await capture('invocation-parent')
    await openChild.press('Enter')
    await childQuestion.waitFor()
    assert.equal(new URL(page.url()).searchParams.get('run'), childId)
    if (width >= 720) {
      const activeRoot = page.locator('[data-workflow-row][aria-current=page]')
      await activeRoot.getByText('Publish the verified draft', { exact: true }).waitFor()
      assert.equal(await page.locator('[data-workflow-row]').filter({ hasText: 'Verify the draft and review' }).count(), 0)
    }
    await noOverflow()
    await capture('invocation-child')
    await goParent.click()
    await page.getByRole('heading', { name: 'Publish the verified draft', exact: true }).waitFor()
  }
  await openChild.click()
  await childQuestion.getByRole('button', { name: 'Ready', exact: true }).click()
  await page.getByText('Answer recorded.', { exact: true }).waitFor()
  await goParent.click()
  await card.getByText('Completed', { exact: true }).waitFor()
  await card.getByText('Outcome', { exact: true }).click()
  await card.getByLabel('Child workflow outcome').filter({ hasText: '"choice": "Ready"' }).waitFor()
  await capture('invocation-completed')
  assert.equal(new URL(page.url()).searchParams.get('run'), parent)
  fixtureTime += 1000
  const skippedRun = await start('skip-draft', 'skip-draft', 'Already reviewed')
  await page.goto(base + '/workflows?' + query({ view: 'workspace', filter: 'all' }))
  const showSkipped = page.getByRole('link', { name: 'Show 1 skipped', exact: true })
  await showSkipped.waitFor()
  assert.equal(await page.locator('[data-workflow-row]').filter({ hasText: 'Already reviewed draft' }).count(), 0)
  await showSkipped.click()
  await page.locator('[data-workflow-row]').filter({ hasText: 'Already reviewed draft' }).click()
  assert.equal(new URL(page.url()).searchParams.get('run'), skippedRun)
  await page.locator('[data-workflow-run-meta]').getByText('Skipped', { exact: true }).waitFor()
  await capture('invocation-skipped')
  fixtureTime += 1000
  const parallel = await start('publish-draft', 'parallel-review', 'Parallel review')
  const siblings = (await wait(parallel, 'waiting')).steps.filter((step: any) => step.kind === 'invoke')
  await Promise.all(siblings.map((step: any) => wait(step.childRunId, 'waiting')))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: parallel }))
  const draftA = page.locator('[data-workflow-child-pick]').filter({ hasText: 'Review draft A' })
  const draftB = page.locator('[data-workflow-child-pick]').filter({ hasText: 'Review draft B' })
  await draftB.press('Enter')
  assert.equal(await draftB.getAttribute('aria-pressed'), 'true')
  assert.equal(await draftA.getAttribute('aria-pressed'), 'false')
  const draftBLink = card.getByRole('link', { name: 'Open run Review draft B', exact: true })
  await draftBLink.waitFor()
  assert.equal(new URL((await draftBLink.getAttribute('href'))!, base).searchParams.get('run'), siblings[1].childRunId)
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  await draftBLink.waitFor()
  await draftA.press('Enter')
  await card.getByRole('link', { name: 'Open run Review draft A', exact: true }).waitFor()
  await noOverflow()
  await capture('invocation-selection')

  fixtureTime += 1000
  const cleanupId = await start('cleanup-draft', 'cleanup-retry', 'Finish the draft')
  const readCleanup = async (attempts: number) => {
    const deadline = performance.now() + 5000
    while (performance.now() < deadline) {
      const detail = await fetch(base + '/workflows/run?' + query({ id: cleanupId })).then(response => response.json())
      const step = detail.steps.find((item: any) => item.kind === 'cleanup')
      if (step?.status === 'failed' && step.attempts === attempts) return step
      await Bun.sleep(30)
    }
    throw new Error('Cleanup did not record attempt ' + attempts)
  }
  const retry = await readCleanup(1)
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: cleanupId }))
  const cleanupCard = page.locator('[data-workflow-step-card]').filter({ has: page.getByText('Cleanup', { exact: true }) })
  await cleanupCard.locator('summary').getByText('Failed', { exact: true }).waitFor()
  assert.equal(await cleanupCard.locator('time').getAttribute('datetime'), retry.retryAt)
  await cleanupCard.locator('summary').click()
  await cleanupCard.getByText('1 attempt', { exact: true }).waitFor()
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('cleanup-retry')
  }
  for (const [index, delay] of [2000, 4000, 8000].entries()) {
    fixtureTime += delay
    const tick = await start('check-drafts', 'cleanup-tick-' + index, 'Inspect draft cleanup')
    await wait(tick, 'completed')
    await readCleanup(index + 2)
  }
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  const failure = page.getByRole('region', { name: 'Cleanup failure' })
  const retryButton = failure.getByRole('button', { name: 'Retry cleanup', exact: true })
  await retryButton.waitFor()
  assert.ok((await retryButton.boundingBox())!.height >= 44)
  assert.equal(await cleanupCard.locator('[data-workflow-retry-time]').count(), 0)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('cleanup-exhausted')
  }
  writeFileSync(cleanupGate, '')
  await retryButton.press('Enter')
  await page.getByText('Cleanup queued.', { exact: true }).waitFor()
  await cleanupCard.locator('summary').getByText('Completed', { exact: true }).waitFor()
  await page.getByLabel('Workflow result').filter({ hasText: '"prepared": true' }).waitFor()
  assert.equal(readFileSync(cleanupWork, 'utf8'), 'prepared\n')
  await capture('cleanup-completed')

  fixtureTime += 1000
  const recoveryId = await start('recover-draft', 'recovery-draft', 'Recover draft')
  const pausedRecovery = await wait(recoveryId, 'paused')
  const recoveryUrl = base + '/workflows?' + query({ view: 'workspace', run: recoveryId })
  const pausePanel = page.getByRole('region', { name: 'Paused workflow' })
  await page.goto(recoveryUrl)
  await pausePanel.getByRole('heading', { name: 'Paused at Check dependency', exact: true }).waitFor()
  const scheduledRetry = pausePanel.locator('time')
  assert.equal(await scheduledRetry.getAttribute('datetime'), pausedRecovery.run.resumesAt)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    if (width < 720) assert.ok((await pausePanel.getByRole('button', { name: 'Resume', exact: true }).boundingBox())!.height >= 44)
    await capture('resume-scheduled')
  }
  const heldId = await start('hold-draft', 'held-draft', 'Hold draft')
  await wait(heldId, 'paused')
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: heldId }))
  await pausePanel.getByText('Waiting for manual resume.', { exact: true }).waitFor()
  assert.equal(await scheduledRetry.count(), 0)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('resume-held')
  }
  await page.goto(recoveryUrl)
  await scheduledRetry.waitFor()
  assert.equal(await scheduledRetry.getAttribute('datetime'), pausedRecovery.run.resumesAt)
  writeFileSync(autoGate, '')
  fixtureTime = Date.parse(pausedRecovery.run.resumesAt)
  const tickRun = await start('check-drafts', 'recovery-tick', 'Refresh the draft list')
  await wait(tickRun, 'completed')
  const recovered = await wait(recoveryId, 'completed')
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  await page.getByLabel('Workflow result').filter({ hasText: '"recovered": true' }).waitFor()
  await pausePanel.waitFor({ state: 'hidden' })
  assert.equal(readFileSync(autoWork, 'utf8'), 'prepared\n')
  assert.deepEqual(recovered.steps.map((entry: any) => entry.attempts), [1, 2])
  await capture('resume-completed')

  fixtureTime += 1000
  const retryTitle = 'Read optional checks before publishing the draft'
  const retryId = await start('retry-checks', 'retry-checks', retryTitle)
  const waitingStep = await wait(retryId, 'waiting')
  assert.equal(waitingStep.steps[1].retryAt, new Date(fixtureTime + 4000).toISOString())
  assert.ok(!JSON.stringify(waitingStep).includes('"tried"'))
  const retryStep = page.locator('[data-workflow-step-card]').filter({ hasText: 'Read optional checks' })
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: retryId }))
  await retryStep.getByText('Retry scheduled', { exact: true }).waitFor()
  assert.equal(await retryStep.locator('time').getAttribute('datetime'), waitingStep.steps[1].retryAt)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('step-retry-scheduled')
  }
  fixtureTime = Date.parse(waitingStep.steps[1].retryAt)
  const handled = await wait(retryId, 'completed')
  assert.deepEqual(handled.steps.map((entry: any) => entry.attempts), [1, 2])
  assert.equal(handled.run.pauses, 0)
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  await page.getByLabel('Workflow result').filter({ hasText: 'Continue with the existing draft' }).waitFor()
  await retryStep.getByText('Failure handled', { exact: true }).waitFor()
  await retryStep.locator('summary').click()
  await retryStep.getByText('Checks are temporarily unavailable.', { exact: true }).waitFor()
  assert.equal(await retryStep.locator('time').count(), 0)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('step-try-handled')
  }

  fixtureTime += 1000
  const sleepTitle = 'Let the draft checks settle before reading their result'
  const sleepId = await start('let-checks-settle', 'draft-sleep', sleepTitle)
  const sleeping = await wait(sleepId, 'waiting')
  assert.equal(sleeping.run.sleepingOn, 'Let the checks settle')
  const sleepStep = page.locator('[data-workflow-step-card]').filter({ hasText: 'Let the checks settle' })
  await page.goto(base + '/workflows?' + query({ view: 'workspace', run: sleepId }))
  await sleepStep.getByText('Sleeping', { exact: true }).waitFor()
  assert.equal(await sleepStep.locator('time').getAttribute('datetime'), sleeping.steps[1].wakesAt)
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('sleep-pending')
  }
  fixtureTime = Date.parse(sleeping.steps[1].wakesAt)
  const woke = await wait(sleepId, 'completed')
  assert.equal(woke.steps[1].endedAt, sleeping.steps[1].wakesAt)
  assert.equal(woke.steps[1].status, 'completed')
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  await sleepStep.getByText('Slept', { exact: true }).waitFor()
  assert.equal(await sleepStep.locator('time').count(), 0)
  await page.getByLabel('Workflow result').filter({ hasText: '"settled": true' }).waitFor()
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('sleep-completed')
  }

  fixtureTime += 1000
  const agentTitle = 'Check the draft through a linked provider thread'
  const agentId = await start('check-draft-with-agent', 'draft-agent', agentTitle)
  const workingAgent = await wait(agentId, 'waiting')
  const agentUrl = base + '/workflows?' + query({ view: 'workspace', run: agentId })
  await page.goto(agentUrl)
  const workingStep = page.locator('[data-workflow-step-item]').filter({ hasText: 'Inspect draft quality' })
  await workingStep.getByText('Agent working', { exact: true }).waitFor()
  const watch = page.getByRole('button', { name: 'Watch live for Inspect draft quality' })
  const threadId = workingAgent.steps[0].sessionId
  const pane = page.getByRole('complementary', { name: 'Workflow transcripts' })
  const closePane = page.getByRole('button', { name: 'Close transcript pane' })
  const firstFrame = page.frameLocator('iframe[title="Transcript for Inspect draft quality"]')
  const firstTab = page.getByRole('tab', { name: 'Inspect draft quality' })
  const frameRequest = page.waitForResponse(response => new URL(response.url()).pathname === '/workflows/thread')
  await watch.click()
  await pane.waitFor()
  await firstFrame.getByText('Checking the latest draft.', { exact: true }).waitFor()
  assert.equal(await firstFrame.locator('[data-harness-sidebar]').count(), 0)
  const fullThread = page.getByRole('link', { name: 'Open as a full thread' })
  assert.equal(await fullThread.getAttribute('href'), '/s/' + threadId + '#turn-1')
  const frameResponse = await frameRequest
  assert.equal(frameResponse.status(), 200)
  assert.equal(frameResponse.headers()['content-security-policy'], "frame-ancestors 'self'")
  assert.equal(frameResponse.headers()['x-frame-options'], 'SAMEORIGIN')
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    assert.equal(await page.locator('[data-workflows-header]').isVisible(), width >= 768)
    const button = await closePane.boundingBox()
    const composer = await firstFrame.getByRole('textbox', { name: 'Message', exact: true }).boundingBox()
    assert.ok(button && button.x >= 0 && button.x + button.width <= width)
    assert.ok(composer && composer.x >= 0 && composer.x + composer.width <= width && composer.y + composer.height <= height)
    await capture('agent-working-pane')
  }
  await closePane.click()
  await pane.waitFor({ state: 'hidden' })
  await page.waitForFunction(() => document.activeElement?.matches('[data-workflow-agent-thread]'))
  await watch.click()
  await firstFrame.getByRole('region', { name: 'Conversation' }).press('Escape')
  await pane.waitFor({ state: 'hidden' })
  await watch.click()
  await page.reload()
  await firstFrame.getByText('Checking the latest draft.', { exact: true }).waitFor()
  assert.equal(await firstTab.getAttribute('aria-selected'), 'true')
  writeFileSync(agentGate, '')
  const resolvedAgent = await wait(agentId, 'completed')
  assert.deepEqual(resolvedAgent.run.result, { ready: true })
  assert.equal(resolvedAgent.steps[0].attempts, 2)
  assert.equal(resolvedAgent.steps[0].sessionId, threadId)
  await firstFrame.getByText('{"ready":true}', { exact: true }).waitFor()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('link', { name: 'Refresh runs', exact: true }).click()
  await page.getByLabel('Workflow result').filter({ hasText: '"ready": true' }).waitFor()
  const notes = page.getByRole('button', { name: 'Transcript for Confirm related notes' })
  await notes.click()
  const secondTab = page.getByRole('tab', { name: 'Confirm related notes' })
  const secondFrame = page.frameLocator('iframe[title="Transcript for Confirm related notes"]')
  await secondFrame.getByText('The notes are in order.', { exact: true }).waitFor()
  assert.equal(await page.locator('iframe').count(), 1)
  await secondTab.press('ArrowLeft')
  await firstFrame.getByText('Checking the latest draft. The draft is ready.', { exact: true }).waitFor()
  assert.equal(await firstTab.getAttribute('aria-selected'), 'true')
  const composer = firstFrame.getByRole('textbox', { name: 'Message', exact: true })
  const inert = await composer.evaluate(element => element.closest('[inert]')?.tagName)
  assert.equal(inert, undefined, 'The embedded composer must remain interactive.')
  await composer.fill('Review the fixture again.')
  await firstFrame.getByRole('button', { name: 'Send', exact: true }).click()
  await firstFrame.locator('[data-approve]').click()
  await firstFrame.getByText('The follow-up is recorded.', { exact: true }).waitFor()
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('agent-completed-pane')
  }
  await page.getByRole('button', { name: 'Close transcript for Confirm related notes' }).click()
  assert.equal(await page.getByRole('tab').count(), 1)
  const fullResponse = await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/s/' + threadId), fullThread.click()]).then(([response]) => response)
  assert.equal(fullResponse.headers()['x-frame-options'], 'DENY')
  await page.getByRole('navigation', { name: 'Workflow origin' }).getByRole('link', { name: 'Workflow run ' + agentTitle }).waitFor()
  await capture('agent-linked-thread')
  await page.getByRole('navigation', { name: 'Workflow origin' }).getByRole('link').click()
  await page.getByRole('heading', { name: agentTitle, exact: true }).waitFor()

  for (const exit of ['pagehide', 'link', 'form'] as const) {
    await page.waitForFunction(() => document.querySelector('[aria-label="Refresh runs"]')?.getAttribute('aria-busy') !== 'true')
    const pollLifecycle = await page.evaluate(async (exit) => {
      const signalForPoll = Promise.withResolvers<AbortSignal>()
      const originalFetch = window.fetch
      window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input === 'string' && input.startsWith('/workflows/view?') && init?.signal) {
          const signal = init.signal
          signalForPoll.resolve(signal)
          return new Promise<Response>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
        return originalFetch(input, init)
      }) as typeof fetch
      try {
        document.querySelector<HTMLAnchorElement>('[aria-label="Refresh runs"]')!.click()
        const signal = await Promise.race([signalForPoll.promise, new Promise<null>(resolve => setTimeout(() => resolve(null), 2000))])
        if (!signal) return { started: false, cancelled: false }
        if (exit === 'link') {
          window.addEventListener('click', event => event.preventDefault(), { once: true })
          document.querySelector<HTMLAnchorElement>('a[href*="page=definitions"]')!.click()
        }
        else if (exit === 'form') {
          document.querySelector('[data-workflow-dialog] form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
        }
        else window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
        return { started: true, cancelled: signal.aborted }
      }
      finally {
        window.fetch = originalFetch
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
      }
    }, exit)
    assert.deepEqual(pollLifecycle, { started: true, cancelled: true }, exit)
  }
  await page.waitForFunction(() => document.querySelector('[aria-label="Refresh runs"]')?.getAttribute('aria-busy') !== 'true')

  // A prompt saved to run later. Unlike a workflow, nothing about a task lives
  // in a file on the host, so the page is the whole of it.
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(base + '/workflows?' + query({ view: 'workspace' }))
  await page.locator('[data-workflow-tasks-link]').click()
  await page.locator('#workflow-tasks-heading').waitFor()
  await page.locator('[data-workflow-tasks-empty]').waitFor()
  assert.equal(await page.locator('[data-workflow-task-form-heading]').textContent(), 'New task')
  await noOverflow()
  await capture('tasks-empty')

  await page.locator('[data-workflow-task-title-input]').fill('Sweep the queue')
  await page.locator('[data-workflow-task-prompt-input]').fill('Check the queue and report what is stuck.')
  await page.locator('[data-workflow-task-mode]').selectOption('interval')
  await page.locator('[data-workflow-task-every]').fill('1')
  await page.locator('[data-workflow-task-save]').click()
  await page.locator('[data-workflow-task]').waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Task saved.')
  assert.equal(await page.locator('[data-workflow-task-cadence]').textContent(), 'Every 1 minute')
  // The first firing is timed from the save, so the page can say when it is due.
  assert.equal(await page.locator('[data-workflow-task-next]').getAttribute('datetime'), new Date(fixtureTime + 60_000).toISOString())
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await noOverflow()
    await capture('tasks-saved')
  }
  await page.setViewportSize({ width: 1440, height: 900 })

  // A refused save hands the form back with the words still in it, rather than
  // asking for a long prompt to be typed again.
  await page.locator('[data-workflow-task-title-input]').fill('One off')
  await page.locator('[data-workflow-task-prompt-input]').fill('Run this once, when I say.')
  await page.locator('[data-workflow-task-mode]').selectOption('once')
  await page.locator('[data-workflow-task-save]').click()
  const taskError = page.locator('[data-workflow-task-error]')
  await taskError.waitFor()
  assert.equal(await taskError.textContent(), 'Enter a date and time for the single run.')
  assert.equal(await page.locator('[data-workflow-task-prompt-input]').inputValue(), 'Run this once, when I say.')
  assert.equal(await page.locator('[data-workflow-task]').count(), 1)
  await noOverflow()
  await capture('tasks-refused')

  // Pausing stops the firings without throwing the prompt away, and resuming
  // times the next one from the resume rather than from the time the pause
  // dropped. The refused save left the list on screen, so this carries straight on.
  await page.getByRole('button', { name: 'Pause task Sweep the queue' }).click()
  await page.locator('[data-workflow-task-state]').getByText('Paused', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Task paused. It will not run until you resume it.')
  assert.equal(await page.locator('[data-workflow-task-next]').count(), 0)
  await noOverflow()
  await capture('tasks-paused')
  fixtureTime += 30_000
  await page.getByRole('button', { name: 'Resume task Sweep the queue' }).click()
  await page.locator('[data-workflow-task-next]').waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Task resumed. Its next run is timed from now.')
  assert.equal(await page.locator('[data-workflow-task-next]').getAttribute('datetime'), new Date(fixtureTime + 60_000).toISOString())

  // Editing opens the stored task in the same form, and saves back to it rather
  // than adding a second task.
  await page.getByRole('link', { name: 'Edit Sweep the queue' }).click()
  await page.locator('[data-workflow-task-form-heading]').getByText('Edit task', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-workflow-task-every]').inputValue(), '1')
  await page.locator('[data-workflow-task-prompt-input]').fill('Check the queue, then open what is stuck.')
  await page.locator('[data-workflow-task-save]').click()
  await page.locator('[data-workflow-task-prompt]').getByText('Check the queue, then open what is stuck.', { exact: true }).waitFor()
  assert.equal(await page.locator('[data-workflow-task]').count(), 1)
  await noOverflow()
  await capture('tasks-edited')

  await page.getByRole('button', { name: 'Remove Sweep the queue' }).click()
  await page.locator('[data-workflow-tasks-empty]').waitFor()
  assert.equal(await page.locator('[data-workflow-notice]').textContent(), 'Task removed.')
  const writes = JSON.parse(readFileSync(cli.state, 'utf8')).issueCreate.writes
  assert.equal(writes.length, 1)
  assert.deepEqual(errors, [])
  if (destination) {
    const manifest = {
      revision: Bun.spawnSync(['git', 'rev-parse', 'HEAD']).stdout.toString().trim(),
      platform: process.platform, osRelease: release(), browser: browserType.name(), browserVersion: browser.version(),
      appearance, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, fixtureClock: new Date(fixtureClock).toISOString(),
      captures, passed: true,
    }
    writeFileSync(join(destination, 'workflows-' + browserType.name() + '-' + appearance + '.json'), JSON.stringify(manifest, null, 2))
  }
  console.log('Workflow drive passed for ' + browserType.name() + ' ' + appearance)
}
finally {
  await browser?.close()
  host.stop()
  process.env.PATH = PATH
  Date.now = originalNow
  rmSync(directory, { recursive: true, force: true })
}
