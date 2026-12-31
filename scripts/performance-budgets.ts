/**
 * The §11 performance budgets, enforced. PLAN.md promises "lint → typecheck →
 * test → perf budgets" in CI; this is the fourth step.
 *
 * The budgets run headless, against a real server in a child process — a
 * child, not in-process, so the RSS numbers are the server's own and not this
 * script's socket client and buffers:
 *
 *   idle RSS                 < 100MB   server booted, projection hydrated
 *                                      (re-baselined from 60: Bun's own
 *                                      runtime floor is ~32MB before a line of
 *                                      harness runs — measured 2026-08-17,
 *                                      server idles at ~81MB)
 *   heap growth, 20 sessions < 10MB    sessions in the projection, weighed
 *                                      before anything has been rendered
 *                                      (drivers are lazy, they spawn on the
 *                                      first turn, so this is the bookkeeping
 *                                      a regression would grow). Reads 0.9MB
 *   retained heap growth     < 160MB   what the server still holds over idle
 *                                      once a full collection has run: the
 *                                      projection, the event pile and whatever
 *                                      the SSR path keeps
 *   SSR render of /          < 270ms   median of 9, 3 profiles seeded, with a
 *                                      400ms ceiling on the shared runners
 *                                      (re-baselined 2026-11-30 from 150ms:
 *                                      that figure was the harness slice of
 *                                      the desktop cold-start budget, a
 *                                      product target no tree has ever met.
 *                                      Main's own last 26 CI runs read
 *                                      210-341ms, median 280ms, and 12 of
 *                                      them — 46% — failed the 300ms ceiling
 *                                      the ×2 slack produced, on trees that
 *                                      could not move the number. Seven local
 *                                      runs of main read 176-233ms. Both gates
 *                                      now sit ~17% above the worst reading of
 *                                      their own sample, so the gate catches a
 *                                      regression instead of reporting which
 *                                      runner it landed on. Closing the gap to
 *                                      150ms is issue #11, not this gate)
 *   cached workspace         < 20ms    repeat visit and new draft URLs against
 *                                      the same workspace state
 *   reconnect catch-up       < 200ms   ~600 missed events replayed through
 *                                      subscribe(sinceSeq), the scale of ~30s
 *                                      of unseen deltas
 *
 * Not here: the transcript-append frame budget (needs a browser — the page
 * drive covers it) and the session-list "SSR shell" row, which has no separate
 * render entry point to time until the shell is a thing the server exposes.
 *
 * Time budgets stretch by HARNESS_BUDGET_SLACK (default 1; CI sets 2 for its
 * slower runners). The SSR gate is the exception: a flat ×2 cannot serve both
 * distributions, because the shared runners measure ~1.4× the local figure on
 * this workload but spread 1.6× within themselves, so it carries a measured
 * ceiling per slack step instead. Memory budgets do not stretch, and they are read as heap
 * after a forced collection rather than as process RSS, so that neither a
 * slower runner nor the allocator's mood can change the verdict. The rss lines
 * are still printed, because issue #11 is about that number, but nothing is
 * gated on it. See the note above the collection helper for why.
 *
 * Run from the repo root, bunfig bypassed like the drive scripts:
 *
 *   bun --config=/dev/null scripts/performance-budgets.ts
 */
import { heapSize } from 'bun:jsc'
import { spawn } from 'node:child_process'
import { execSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import { decode, encode } from '../packages/contract/src/index'
import { derivedId } from '../packages/engine/src/index'

// --- child mode: just be the server -----------------------------------------

if (process.argv[2] === '--serve') {
  // On SIGUSR2, collect and report what is still held. Both halves have to
  // happen in here: Bun.gc is only reachable from inside the process, and so
  // is the heap figure, which is the only memory number about this server that
  // does not depend on when its allocator feels like returning pages.
  process.on('SIGUSR2', () => {
    Bun.gc(true)
    // Read JavaScriptCore's post-collection heap. On Bun 1.3.14 the Node
    // compatibility counter can disagree with it by tens of MiB immediately
    // after collection, even with an unchanged workload.
    console.log(`collected ${heapSize()}`)
  })
  const { serve } = await import('../packages/server/src/index')
  await serve({ port: Number(process.argv[4]), databasePath: process.argv[3] })
  console.log('serving')
}
else {
  await orchestrate()
}

async function orchestrate(): Promise<void> {
  const root = join(import.meta.dir, '..')
  const lock = Bun.JSONC.parse(readFileSync(join(root, 'bun.lock'), 'utf8')) as { packages?: Record<string, unknown[]> }
  const manifestPath = Bun.resolveSync('@stacksjs/stx/package.json', join(root, 'packages/server/src'))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: string }
  const locked = lock.packages?.['@stacksjs/stx']?.[0]
  const runtime = `@stacksjs/stx@${manifest.version}`
  if (runtime !== locked)
    throw new Error(`Buddy SSR resolves ${runtime} at ${manifestPath}, but bun.lock records ${locked}. Check for a stale workspace install and rerun buddy upgrade or use a clean frozen install.`)
  console.log(`SSR runtime: ${runtime} (${relative(root, manifestPath)})`)

  const slack = Number(process.env.BUDDY_BUDGET_SLACK ?? process.env.HARNESS_BUDGET_SLACK ?? '1')
  const dir = mkdtempSync(join(tmpdir(), 'buddy-budgets-'))
  const dbPath = join(dir, 'budgets.sqlite')

  const { Database } = await import('bun:sqlite')
  const db = new Database(dbPath)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT)')
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER, turn_id INTEGER, seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT, command_id TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.exec('CREATE TABLE command_receipts (id INTEGER PRIMARY KEY AUTOINCREMENT, command_id TEXT NOT NULL UNIQUE, seqs TEXT, at INTEGER, created_at TEXT, updated_at TEXT, uuid TEXT)')
  db.close()

  const port = 3985
  const child = spawn(
    process.execPath,
    ['--config=/dev/null', import.meta.path, '--serve', dbPath, String(port)],
    { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] },
  )

  const heaps: number[] = []
  let childOut = ''
  child.stdout.on('data', (chunk: Buffer) => {
    childOut += chunk.toString()
    heaps.length = 0
    for (const match of childOut.matchAll(/collected (\d+)/gu)) heaps.push(Number(match[1]) / 1024 / 1024)
  })

  const failures: string[] = []
  try {
    await waitForHealth(port)

    const rssOf = (): number => {
      // ps reports KB; the budget speaks MB.
      const kb = Number(execSync(`ps -o rss= -p ${child.pid}`).toString().trim())
      return kb / 1024
    }

    const report = (name: string, measured: number, budget: number, unit: string, stretched: number): void => {
      const ok = measured <= stretched
      const reason = Math.abs(stretched - budget * slack) < 0.5 ? `slack ×${slack}` : 'runner ceiling'
      const slackNote = stretched === budget ? '' : ` (${reason} → ${stretched}${unit})`
      console.log(`${ok ? '✓' : '✗'} ${name}: ${measured.toFixed(1)}${unit} against ${budget}${unit}${slackNote}`)
      if (!ok) failures.push(name)
    }

    // What the server still holds, after a collection, as the server itself
    // accounts for it.
    //
    // This deliberately does not gate on RSS. Process RSS cannot answer the
    // question: a page the server has finished with stays in RSS until the
    // allocator hands it back, and that happens on its own schedule. Measured
    // here on one unchanged tree, RSS after a collection read 35.8MB, 513.8MB,
    // 182.2MB and 442.5MB across four runs, and repeating the collection or
    // waiting for the figure to stop moving did not fix it, because there is
    // nothing stable to wait for. The old 350MB gate read the same quantity
    // and so decided every pull request on allocator timing.
    //
    // The heap after a full collection is the honest version of the same
    // question, and it is the thing a memory regression grows.
    const retainedHeap = async (): Promise<number> => {
      const before = heaps.length
      child.kill('SIGUSR2')
      for (let i = 0; i < 100 && heaps.length === before; i++) await Bun.sleep(100)
      if (heaps.length === before) throw new Error('the server never acknowledged a collection')
      return heaps[heaps.length - 1]
    }

    // 1. Idle RSS — nothing seeded yet, projection hydrated from an empty log.
    const idle = rssOf()
    report('idle RSS', idle, 100, 'MB', 100)
    const idleHeap = await retainedHeap()
    console.log(`  idle heap: ${idleHeap.toFixed(1)}MB`)

    // 2. Seed: 3 profiles, a trusted workspace each, 20 sessions across them.
    // Entity ids derive from command ids, so they are computable client-side.
    const socket = await connect(port)
    let commandN = 0
    const dispatch = async (command: unknown): Promise<number> => {
      const id = `pb_${commandN++}`
      socket.send({ t: 'dispatch', envelope: { id, at: Date.now(), command } })
      await socket.until(frame => frame.t === 'dispatched' && frame.id === id)
      return derivedId(id)
    }

    const sessionsPerProfile = [7, 7, 6]
    let firstProfileId = 0
    for (let p = 0; p < 3; p++) {
      const profileId = await dispatch({ type: 'profile.create', name: `Budget ${p}` })
      if (p === 0) firstProfileId = profileId
      const workspaceId = await dispatch({ type: 'workspace.add', profileId, path: join(dir, `ws-${p}`) })
      await dispatch({ type: 'workspace.trust', workspaceId, trusted: true })
      for (let s = 0; s < sessionsPerProfile[p]; s++)
        await dispatch({ type: 'session.create', workspaceId, driverKind: 'claude' })
    }

    // The 20 sessions weighed where nothing else has allocated yet. This is
    // the measurement the old 350MB gate claimed to be making.
    console.log(`  rss after seed: ${rssOf().toFixed(1)}MB`)
    report('heap growth, 20 sessions open', await retainedHeap() - idleHeap, 10, 'MB', 10)

    // 3. SSR of / — median of 9 after 3 warmups. Change visible state
    // between requests and confirm it was rendered. Draft IDs themselves
    // do not change the workspace HTML, so they cannot cause a render miss.
    const renderRevision = async (revision: number): Promise<number> => {
      const name = `Budget revision ${revision}`
      await dispatch({ type: 'profile.update', profileId: firstProfileId, name })
      return fetchRoot(port, { draft: 'web_budget_0', profileName: name, expect: 'miss' })
    }
    for (let i = 0; i < 3; i++) await renderRevision(i)
    const renders: number[] = []
    for (let i = 3; i < 12; i++) renders.push(await renderRevision(i))
    // 270ms covers the local distribution and 200ms per slack step puts the
    // shared runners at 400ms; both are ~17% above the worst reading of their
    // own sample. See the header for the samples and for why this budget does
    // not take the flat ×2.
    report('SSR render of /', median(renders), 270, 'ms', Math.max(270, 200 * slack))
    console.log(`  rss after renders: ${rssOf().toFixed(1)}MB`)

    // An unchanged workspace template should serve both repeated opens and
    // brand-new drafts. Their private composer contents live in client storage.
    const profileName = 'Budget revision 11'
    report('cached render of /', await fetchRoot(port, { draft: 'web_budget_0', profileName, expect: 'hit' }), 20, 'ms', 20 * slack)
    const freshDrafts: number[] = []
    for (let i = 1; i <= 12; i++)
      freshDrafts.push(await fetchRoot(port, { draft: `web_budget_${i}`, profileName, expect: 'hit' }))
    report('cached workspace for a new draft', median(freshDrafts), 20, 'ms', 20 * slack)

    // 4. Reconnect: pile up ~600 events, then time a cold subscribe from zero
    // to its `subscribed` marker — the lossless-reconnect path.
    for (let i = 0; i < 600; i++)
      await dispatch({ type: 'profile.update', profileId: firstProfileId, name: i % 2 ? 'Budget A' : 'Budget B' })
    const late = await connect(port)
    const t0 = performance.now()
    late.send({ t: 'subscribe', sessionId: 0, sinceSeq: 0 })
    await late.until(frame => frame.t === 'subscribed')
    report('reconnect catch-up', performance.now() - t0, 200, 'ms', 200 * slack)
    late.close()

    // 5. What the server still holds with the sessions and the event pile
    // resident. RSS is diagnostic. The JavaScriptCore sample measures the
    // live graph and its backing memory as of the forced collection.
    console.log(`  rss after event pile + replay: ${rssOf().toFixed(1)}MB`)
    report('retained heap growth', await retainedHeap() - idleHeap, 160, 'MB', 160)

    socket.close()
  }
  finally {
    child.kill()
    rmSync(dir, { recursive: true, force: true })
  }

  if (failures.length > 0) {
    console.error(`\n${failures.length} budget(s) exceeded: ${failures.join(', ')}`)
    process.exit(1)
  }
  console.log('\nall budgets hold')
  process.exit(0)
}

async function fetchRoot(port: number, options: { draft: string, profileName: string, expect: 'hit' | 'miss' }): Promise<number> {
  const query = `?draft=${options.draft}`
  const t0 = performance.now()
  const response = await fetch(`http://127.0.0.1:${port}/${query}`)
  const html = await response.text()
  const elapsed = performance.now() - t0
  if (response.status !== 200) throw new Error(`GET /${query} answered ${response.status}`)
  if (!html.includes(options.profileName)) throw new Error(`GET /${query} did not render the current profile name`)
  if (!/aria-label="Message"\s+autofocus/u.test(html)) throw new Error(`GET /${query} did not render a fresh draft composer`)
  // The render cache is part of the perf contract: a gate that thinks it is
  // timing a render while timing a Map lookup gates nothing.
  const cache = response.headers.get('x-render-cache')
  if (options.expect && cache !== options.expect)
    throw new Error(`GET /${query} expected a render-cache ${options.expect}, got ${cache}`)
  return elapsed
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

async function waitForHealth(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`)
      if (response.ok) return
    }
    catch {}
    await Bun.sleep(100)
  }
  throw new Error('server never became healthy')
}

interface BudgetSocket {
  send: (frame: unknown) => void
  until: (match: (frame: any) => boolean) => Promise<any>
  close: () => void
}

async function connect(port: number): Promise<BudgetSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  socket.binaryType = 'arraybuffer'
  const inbox: any[] = []
  let waiter: { match: (frame: any) => boolean, resolve: (frame: any) => void } | null = null
  socket.onmessage = (event) => {
    const frame = decode(new Uint8Array(event.data as ArrayBuffer))
    if (waiter?.match(frame)) {
      const { resolve } = waiter
      waiter = null
      resolve(frame)
    }
    else {
      inbox.push(frame)
    }
  }
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = () => reject(new Error('socket connect failed'))
  })
  return {
    send: frame => socket.send(encode(frame)),
    until: (match) => {
      const buffered = inbox.findIndex(match)
      if (buffered >= 0) return Promise.resolve(inbox.splice(buffered, 1)[0])
      return new Promise((resolve, reject) => {
        waiter = { match, resolve }
        setTimeout(() => reject(new Error('no matching frame in 15s')), 15000)
      })
    },
    close: () => socket.close(),
  }
}
