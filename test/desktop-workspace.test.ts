import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import handleNativeRequest from '../app/Desktop/Agent'
import { chooseFolder } from '../app/Desktop/folder-picker'
import { parseCodexReview } from '../src/ai/providers/codex-cli'
import { diffLines, fixPlace, gitHubUrl, visibleItems, workKey, type WorkItem } from '../src/runs/model'
import { addCheckout, applyReviewFix, command, commitAppliedFix, createWorkspace, loadBuddyProjects, loadSaved, recoverReviewFixes, registerBuddyProject, removeFixWorktree, reviewReport, testAppliedFix, testResultLabel, unregisterBuddyProject, writeSaved } from '../src/runs'
import { github, githubRepository } from '../src/git/github-work'

const issue: WorkItem = {
  kind: 'issue', repository: 'stacksjs/stacks', number: 42, title: 'Refresh the queue', state: 'open',
  updatedAt: '2026-11-28', author: 'octocat', bot: false, labels: ['performance'],
}

test('uses repository-qualified GitHub issue and pull request identities', () => {
  expect(githubRepository('git@github.com:StacksJS/Stacks.git')).toBe('stacksjs/stacks')
  expect(githubRepository('https://github.com/stacksjs/stx/')).toBe('stacksjs/stx')
  expect(githubRepository('https://example.com/stacksjs/stacks')).toBeNull()
  expect(githubRepository('https://github.com/stacksjs/..')).toBeNull()
  expect(workKey(issue)).toBe('stacksjs/stacks#42')
  expect(gitHubUrl(issue)).toBe('https://github.com/stacksjs/stacks/issues/42')
  expect(gitHubUrl({ ...issue, kind: 'pull' })).toBe('https://github.com/stacksjs/stacks/pull/42')
})

test('filters by repository, issue kind, text, author and bot identity', () => {
  const items: WorkItem[] = [
    issue,
    { ...issue, number: 43, author: 'ChrisBBreuer' },
    { ...issue, number: 44, author: 'glennmichael123' },
    { ...issue, number: 45, author: 'github-actions[bot]', bot: true },
    { ...issue, number: 46, kind: 'pull' },
    { ...issue, repository: 'stacksjs/stx' },
  ]
  const filters = {
    kind: 'issue' as const,
    repository: issue.repository,
    query: ' PERFORMANCE ',
    otherAuthors: true,
    hideBots: true,
    excludeAuthors: ['chrisbbreuer', 'glennmichael123'],
  }
  expect(visibleItems(items, filters)).toEqual([issue])
  expect(visibleItems(items, { ...filters, kind: 'pull' }).map(item => item.number)).toEqual([46])
  expect(visibleItems(items, { ...filters, query: '#44', otherAuthors: false }).map(item => item.number)).toEqual([44])
})

test('rejects free-form commands and invalid item identifiers in the native agent', async () => {
  const action = await handleNativeRequest(new Request('http://localhost/api/runs', {
    method: 'POST', body: JSON.stringify({ action: 'constructor', project: 'local' }),
  }))
  expect(action.status).toBe(400)
  const details = await handleNativeRequest(new Request('http://localhost/api/item?repo=stacksjs%2Fstacks&kind=pull&number=1.2'))
  expect(details.status).toBe(400)
  const fix = await handleNativeRequest(new Request('http://localhost/api/runs/apply-fix', {
    method: 'POST', body: JSON.stringify({ runId: 'saved-run', fixIndex: 0 }),
  }))
  expect(fix.status).toBe(409)
  const commit = await handleNativeRequest(new Request('http://localhost/api/runs/commit-fix', {
    method: 'POST', body: JSON.stringify({ runId: 'saved-run', fixIndex: 0, message: 'fix: test' }),
  }))
  expect(commit.status).toBe(409)
  const testFix = await handleNativeRequest(new Request('http://localhost/api/runs/test-fix', {
    method: 'POST', body: JSON.stringify({ runId: 'saved-run', fixIndex: 0 }),
  }))
  expect(testFix.status).toBe(409)
  const relProject = await handleNativeRequest(new Request('http://localhost/api/projects', {
    method: 'POST', body: JSON.stringify({ path: './relative-dir' }),
  }))
  expect(relProject.status).toBe(400)
})

test('recovers the exact proposed fix from an earlier saved preview', () => {
  const headSha = 'a'.repeat(40)
  const output = `<!-- buddy:review v1\n{"reviewedSha":"${headSha}"}\n-->\n\nFix preview for PR #42 at ${headSha.slice(0, 12)}\n\n--- a/app.ts\n+++ b/app.ts\n@@ -2,1 +2,2 @@\n-  before()\n+  first()\n+  second()\n✓ ✅ Would post 1 finding(s).`
  expect(recoverReviewFixes(output, 42)).toEqual({
    headSha, fixes: [{ path: 'app.ts', line: 2, original: '  before()', replacement: '  first()\n  second()' }],
  })
  expect(recoverReviewFixes(output.replace('+++ b/app.ts', '+++ b/elsewhere.ts'), 42)).toBeUndefined()
  const spaced = output.replace('--- a/app.ts\n+++ b/app.ts', '--- a/with spaces.ts\t\n+++ b/with spaces.ts\t')
  expect(recoverReviewFixes(spaced, 42)?.fixes[0]?.path).toBe('with spaces.ts')
  // Trailing blank lines before the summary footer should not invalidate recovery.
  const trailingBlank = output.replace('\n✓ ✅ Would post', '\n\n\n✓ ✅ Would post')
  expect(recoverReviewFixes(trailingBlank, 42)?.fixes).toHaveLength(1)
  expect(diffLines('+', '  first()\n  second()')).toBe('+   first()\n+   second()')
  expect(fixPlace({ path: 'src/a.ts', line: 3, original: 'x' })).toBe('a.ts:3')
  expect(fixPlace({ path: 'src/a.ts', line: 3, original: 'x\ny' })).toBe('a.ts:3-4')
})

test('presents saved PR reviews without hiding the finding or dropped files', () => {
  const output = [
    '## 🔍 Review', '', 'A review summary.', '', '**Review effort:** ●●○○○ (2/5)', '',
    '**Findings:** 1 (1 major) — see the inline comments.', '',
    '<details><summary>Walkthrough</summary>', '| `x.ts` | Describes the change. |', '</details>',
    '<details><summary>1 file(s) not reviewed</summary>', '- `y.ts`', '</details>',
    '<!-- buddy:review v1', '{"reviewedSha":"fixture"}', '-->', '',
    'x.ts:12', '**🟠 major** · `correctness`', '', 'A finding to address.', '',
    '```suggestion', 'change()', '```', '', 'Fix preview for PR #42',
  ].join('\n')
  expect(reviewReport(output)).toEqual({
    summary: 'A review summary.', effort: '2/5', counts: '1 finding · 1 major',
    findings: [{ location: 'x.ts:12', severity: 'major', category: 'correctness', description: 'A finding to address.' }],
    walkthrough: [{ path: 'x.ts', description: 'Describes the change.' }], omitted: ['y.ts'],
  })
  expect(reviewReport('A non-review command log')).toBeNull()
  const withCodeFence = [
    '## 🔍 Review', '', 'Summary.', '', '**Review effort:** ●○○○○ (1/5)', '',
    '**Findings:** 1 (1 minor) — see the inline comments.', '',
    '<!-- buddy:review v1', '{"reviewedSha":"fixture"}', '-->', '',
    'x.ts:5', '**🟡 minor** · `style`', '', 'Avoid this pattern:', '', '```ts', 'bad()', '```', '',
    'Posted 1 static-analysis finding(s).',
  ].join('\n')
  expect(reviewReport(withCodeFence)?.findings[0]?.description).toContain('bad()')
  expect(reviewReport(withCodeFence)?.findings[0]?.description).not.toContain('Posted 1 static-analysis')
  expect(testResultLabel('passed', ' 21 pass\n 0 fail')).toBe('21 tests passed')
})

test('applies, tests and commits only the reviewed patch in a detached worktree', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-fix-test-'))
  const source = join(directory, 'source')
  const worktrees = join(directory, 'worktrees')
  const filename = 'with spaces.ts'
  const testFile = 'with spaces.test.ts'
  const git = async (args: string[], cwd = source) => {
    const result = await command(['git', ...args], { cwd })
    if (result.code !== 0) throw new Error(result.error)
    return result.output.trim()
  }
  try {
    mkdirSync(source)
    await git(['init', '-q'])
    await git(['config', 'user.name', 'Buddy Test'])
    await git(['config', 'user.email', 'buddy@example.com'])
    writeFileSync(join(source, filename), 'start\nbefore\nend\n')
    writeFileSync(join(source, testFile), `import { expect, test } from 'bun:test'\ntest('reads the patched file', async () => expect(await Bun.file('./${filename}').text()).toContain('after'))\n`)
    await git(['add', '--', filename, testFile])
    await git(['commit', '-qm', 'Fixture'])
    const headSha = await git(['rev-parse', 'HEAD'])
    writeFileSync(join(source, filename), 'dirty source\n')

    const checkout = { id: 'fixture', name: 'fixture', path: source, repository: 'owner/repo' }
    const fix = { path: filename, line: 2, original: 'before', replacement: 'after\nadded' }
    await expect(applyReviewFix(checkout, 42, headSha, { ...fix, line: 3 }, worktrees)).rejects.toThrow('does not match')
    const worktree = await applyReviewFix(checkout, 42, headSha, fix, worktrees)
    expect(await git(['rev-parse', 'HEAD'], worktree)).toBe(headSha)
    expect(await git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree)).toBe('HEAD')
    expect(await git(['diff', '--cached', '--name-only'], worktree)).toBe('')
    expect(readFileSync(join(worktree, filename), 'utf8')).toBe('start\nafter\nadded\nend\n')
    expect(readFileSync(join(source, filename), 'utf8')).toBe('dirty source\n')

    const result = await testAppliedFix(worktree, worktrees, source, headSha, fix, (files) => { expect(files).toEqual([testFile]) })
    expect(result.status).toBe('passed')
    expect(result.output).toContain('1 pass')
    writeFileSync(join(worktree, filename), 'changed after testing\n')
    await expect(commitAppliedFix(worktree, worktrees, headSha, fix, 'fix: change fixture')).rejects.toThrow('file has changed')
    writeFileSync(join(worktree, filename), 'start\nafter\nadded\nend\n')
    const commit = await commitAppliedFix(worktree, worktrees, headSha, fix, 'fix: change fixture')
    expect(await git(['rev-parse', 'HEAD'], worktree)).toBe(commit.sha)
    expect(await git(['rev-parse', 'HEAD^'], worktree)).toBe(headSha)
    expect(await git(['diff-tree', '--no-commit-id', '--name-only', '-r', commit.sha], worktree)).toBe(filename)
    expect(await git(['status', '--porcelain'], worktree)).toBe('')
    expect(await git(['rev-parse', 'HEAD'])).toBe(headSha)

    // Last-line fix on a file without a trailing newline must also apply and verify byte-for-byte.
    writeFileSync(join(source, 'no-eol.ts'), 'first\nlast')
    await git(['add', '--', 'no-eol.ts'])
    await git(['commit', '-qm', 'No trailing newline'])
    const noEolSha = await git(['rev-parse', 'HEAD'])
    const noEolFix = { path: 'no-eol.ts', line: 2, original: 'last', replacement: 'fixed' }
    const noEolWorktree = await applyReviewFix(checkout, 43, noEolSha, noEolFix, worktrees)
    expect(readFileSync(join(noEolWorktree, 'no-eol.ts'), 'utf8')).toBe('first\nfixed')
    const noEolCommit = await commitAppliedFix(noEolWorktree, worktrees, noEolSha, noEolFix, 'fix: no-eol')
    expect(await git(['rev-parse', 'HEAD'], noEolWorktree)).toBe(noEolCommit.sha)

    // A model often ends its replacement with a line break, which is not part of the line.
    const eolFix = { ...fix, replacement: 'after\n' }
    const eolWorktree = await applyReviewFix(checkout, 44, headSha, eolFix, worktrees)
    expect(readFileSync(join(eolWorktree, filename), 'utf8')).toBe('start\nafter\nend\n')

    // Windows line endings, a range, and lines that go away.
    await Bun.write(join(source, 'crlf.ts'), 'one\r\ntwo\r\nthree\r\nfour\r\n')
    await git(['add', '--', 'crlf.ts'])
    await git(['commit', '-qm', 'Windows line endings'])
    const crlfSha = await git(['rev-parse', 'HEAD'])
    for (const [crlfFix, expected] of [
      [{ path: 'crlf.ts', line: 2, original: 'two\nthree', replacement: 'x\ny\nz' }, 'one\r\nx\r\ny\r\nz\r\nfour\r\n'],
      [{ path: 'crlf.ts', line: 1, original: 'one\ntwo', replacement: '' }, 'three\r\nfour\r\n'],
    ] as const) {
      const crlfWorktree = await applyReviewFix(checkout, 45, crlfSha, crlfFix, worktrees)
      expect(readFileSync(join(crlfWorktree, 'crlf.ts'), 'utf8')).toBe(expected)
      await commitAppliedFix(crlfWorktree, worktrees, crlfSha, crlfFix, 'fix: crlf')
      expect(await git(['status', '--porcelain'], crlfWorktree)).toBe('')
      await git(['worktree', 'remove', '--force', crlfWorktree])
    }

    // Removing keeps a worktree somebody worked in, and a commit on its branch.
    writeFileSync(join(eolWorktree, 'notes.txt'), 'mine')
    await expect(removeFixWorktree(eolWorktree, worktrees, headSha, eolFix)).rejects.toThrow('only the reviewed')
    rmSync(join(eolWorktree, 'notes.txt'))
    expect(await removeFixWorktree(eolWorktree, worktrees, headSha, eolFix)).toBeUndefined()
    writeFileSync(join(worktree, 'notes.txt'), 'mine')
    await expect(removeFixWorktree(worktree, worktrees, headSha, fix, commit)).rejects.toThrow('changes made after')
    rmSync(join(worktree, 'notes.txt'))
    expect(await removeFixWorktree(worktree, worktrees, headSha, fix, commit)).toBe(commit.branch)
    expect([existsSync(eolWorktree), existsSync(worktree)]).toEqual([false, false])
    expect(await git(['rev-parse', commit.branch!])).toBe(commit.sha)
    expect((await git(['worktree', 'list'])).split('\n')).toHaveLength(2)
  }
  finally { rmSync(directory, { recursive: true, force: true }) }
}, 30_000)

test('reads renamed repositories while keeping API requests on GitHub', async () => {
  const requests: string[] = []
  const fetcher = async (url: URL) => {
    requests.push(String(url))
    if (requests.length === 1) return new Response(null, { status: 301, headers: { location: 'https://api.github.com/repositories/42/issues' } })
    return Response.json([{ number: 42 }])
  }
  expect(await github<Array<{ number: number }>>('/repos/owner/old/issues', 'test-token', fetcher)).toEqual([{ number: 42 }])
  expect(requests).toEqual(['https://api.github.com/repos/owner/old/issues', 'https://api.github.com/repositories/42/issues'])

  const outside = async () => new Response(null, { status: 302, headers: { location: 'https://example.com/collect' } })
  await expect(github('/repos/owner/old/issues', 'test-token', outside)).rejects.toThrow('unexpected endpoint')
})

test('accepts a completed Codex response and rejects a tool action in preview', () => {
  const message = { type: 'item.completed', item: { type: 'agent_message', text: '{"summary":"Reviewed"}' } }
  const completed = { type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 8 } }
  const events = (...items: object[]) => items.map(item => JSON.stringify(item)).join('\n')
  const result = parseCodexReview(events(message, completed), 0, '', 'fixture', {})
  expect(result.json).toEqual({ summary: 'Reviewed' })
  expect(result.usage.outputTokens).toBe(8)
  expect(() => parseCodexReview(events({ type: 'item.started', item: { type: 'command_execution' } }, message, completed), 0, '', 'fixture', {})).toThrow('unexpected tool action')
})

test('registers and removes non-Stacks checkouts and supports dynamic excluded authors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-non-stacks-'))
  const repoDir = join(dir, 'my-rust-app')
  const projectsFile = join(dir, 'projects.json')
  const prev = process.env.BUDDY_PROJECTS_FILE
  try {
    mkdirSync(repoDir)
    process.env.BUDDY_PROJECTS_FILE = projectsFile
    expect(loadBuddyProjects()).toEqual([])
    const entry = registerBuddyProject(repoDir)
    expect(entry.name).toBe('my-rust-app')
    expect(loadBuddyProjects()).toHaveLength(1)
    // Registering twice is idempotent
    expect(registerBuddyProject(repoDir).id).toBe(entry.id)
    expect(loadBuddyProjects()).toHaveLength(1)
    expect(unregisterBuddyProject(entry.id)).toBe(true)
    expect(loadBuddyProjects()).toEqual([])

    // Dynamic author exclusion works for any GitHub user
    const items: WorkItem[] = [
      { ...issue, number: 1, author: 'alice' },
      { ...issue, number: 2, author: 'bob' },
    ]
    expect(visibleItems(items, { kind: 'issue', query: '', otherAuthors: true, hideBots: false, excludeAuthors: ['alice'] }).map(i => i.number)).toEqual([2])
  }
  finally {
    if (prev === undefined)
      delete process.env.BUDDY_PROJECTS_FILE
    else
      process.env.BUDDY_PROJECTS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stops everything a command started when it takes too long', async () => {
  const started = Date.now()
  const result = await command(['sh', '-c', 'sleep 30 & echo $!; wait'], { timeout: 300 })

  expect(Date.now() - started).toBeLessThan(5_000)
  expect(result.code).not.toBe(0)
  expect(result.error).toContain('Stopped after')
  const survivor = Number(result.output.trim())
  expect(survivor).toBeGreaterThan(0)
  // A killed process keeps its ID until the system has cleaned up after it.
  const isRunning = (): boolean => {
    try {
      return process.kill(survivor, 0)
    }
    catch {
      return false
    }
  }
  for (const deadline = Date.now() + 3_000; isRunning() && Date.now() < deadline;)
    await Bun.sleep(20)
  expect(isRunning()).toBe(false)
})

test('does not wait for what a finished command left in the background', async () => {
  const started = Date.now()
  const result = await command(['sh', '-c', 'sleep 30 & echo done'], { timeout: 10_000 })

  expect([result.code, result.output]).toEqual([0, 'done\n'])
  expect(Date.now() - started).toBeLessThan(5_000)
})

test('finds newly registered projects when syncing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-sync-'))
  const saved = { file: process.env.BUDDY_PROJECTS_FILE, token: process.env.GH_TOKEN }
  const realFetch = globalThis.fetch
  globalThis.fetch = (async () => Response.json([])) as unknown as typeof fetch
  process.env.BUDDY_PROJECTS_FILE = join(dir, 'projects.json')
  process.env.GH_TOKEN = 'test-token'
  try {
    const workspace = createWorkspace(() => [])
    const before = await workspace.feed('open')
    const repo = join(dir, 'late')
    mkdirSync(repo)
    await command(['git', 'init', '-q'], { cwd: repo })
    await command(['git', 'remote', 'add', 'origin', 'https://github.com/acme/late.git'], { cwd: repo })
    // Registered by the CLI, which this process does not hear about.
    const entry = { id: 'buddy-late', name: 'late', path: repo }
    writeFileSync(join(dir, 'projects.json'), JSON.stringify([entry]))
    while ((await workspace.feed('open')).loading)
      await Bun.sleep(5)

    const after = await workspace.feed('open', true)
    expect(before.projects.some(project => project.id === entry.id)).toBe(false)
    expect(after.projects.some(project => project.id === entry.id)).toBe(true)
  }
  finally {
    globalThis.fetch = realFetch
    for (const [name, value] of [['BUDDY_PROJECTS_FILE', saved.file], ['GH_TOKEN', saved.token]] as const) {
      if (value === undefined)
        delete process.env[name]
      else
        process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}, 20_000)

test('stops a command and what it started when asked to', async () => {
  const stopping = new AbortController()
  const result = command(['sh', '-c', 'echo begun; sleep 30 & wait'], { signal: stopping.signal })
  setTimeout(() => stopping.abort(), 100)
  const started = Date.now()

  expect(await result).toMatchObject({ output: 'begun\n', error: expect.stringContaining('Stopped before it finished') })
  expect(Date.now() - started).toBeLessThan(5_000)
  expect((await command(['sh', '-c', 'sleep 30'], { signal: stopping.signal })).code).not.toBe(0)

  const cancel = await handleNativeRequest(new Request('http://localhost/api/runs/cancel', { method: 'POST', body: JSON.stringify({ runId: 'finished' }) }))
  expect(cancel.status).toBe(409)
})

test('keeps a damaged list before the next save replaces it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-storage-'))
  const file = join(directory, 'nested', 'runs.json')
  expect(loadSaved(file)).toEqual({ entries: [] })

  writeSaved(file, [{ id: 'a' }])
  expect(loadSaved(file)).toEqual({ entries: [{ id: 'a' }] })

  writeFileSync(file, '[{"id":"a"')
  expect(loadSaved(file)).toEqual({ entries: [], keptAt: `${file}.bak` })
  writeSaved(file, [])
  expect(readFileSync(`${file}.bak`, 'utf8')).toBe('[{"id":"a"')
  rmSync(directory, { recursive: true, force: true })
})

test('adds the checkout a chosen folder is in, and only one that is on GitHub', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-add-')))
  const previous = process.env.BUDDY_PROJECTS_FILE
  process.env.BUDDY_PROJECTS_FILE = join(directory, 'projects.json')
  try {
    const checkout = join(directory, 'app')
    mkdirSync(join(checkout, 'src'), { recursive: true })
    await expect(addCheckout(checkout)).rejects.toThrow('is not in a Git checkout')
    await command(['git', 'init', '-q'], { cwd: checkout })
    await expect(addCheckout(checkout)).rejects.toThrow('has no remote on GitHub')
    await command(['git', 'remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: checkout })

    expect(await addCheckout(join(checkout, 'src'))).toMatchObject({ name: 'app', path: checkout })
    expect(loadBuddyProjects().map(({ path }) => path)).toEqual([checkout])
  }
  finally {
    if (previous === undefined) delete process.env.BUDDY_PROJECTS_FILE
    else process.env.BUDDY_PROJECTS_FILE = previous
    rmSync(directory, { recursive: true, force: true })
  }
})

test('tells closing the folder picker from a picker that did not open', async () => {
  const answer = (code: number, output: string, error = '') => async () => ({ code, output, error })
  expect(await chooseFolder(answer(0, '/Users/me/app/\n'))).toBe('/Users/me/app/')
  expect(await chooseFolder(answer(1, '', 'execution error: User canceled. (-128)'))).toBeUndefined()
  await expect(chooseFolder(answer(1, '', 'Not allowed'))).rejects.toThrow('could not open the folder picker. Not allowed')
})

test('stops a run from the window, and says when the history was damaged', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-agent-')))
  const checkout = join(directory, 'app')
  mkdirSync(checkout)
  await command(['git', 'init', '-q'], { cwd: checkout })
  await command(['git', 'remote', 'add', 'origin', 'https://github.com/acme/app.git'], { cwd: checkout })
  writeFileSync(join(directory, 'projects.json'), JSON.stringify([{ id: 'app', name: 'app', path: checkout }]))
  writeFileSync(join(directory, 'buddy-cli'), `#!/bin/sh\necho scanning\ntouch '${join(directory, 'started')}'\nsleep 30\n`, { mode: 0o755 })
  writeFileSync(join(directory, 'runs.json'), '[{')

  // The agent keeps its state per process, as it does in the app.
  const script = `
    const { default: handle } = await import(${JSON.stringify(join(import.meta.dir, '../app/Desktop/Agent.ts'))})
    const call = async (path, body) => await (await handle(new Request('http://localhost' + path, body ? { method: 'POST', body: JSON.stringify(body) } : {}))).json()
    const run = await call('/api/runs', { action: 'scan', project: 'app' })
    while (!await Bun.file(${JSON.stringify(join(directory, 'started'))}).exists()) await Bun.sleep(20)
    await call('/api/runs/cancel', { runId: run.id })
    let state
    do { await Bun.sleep(50); state = await call('/api/runs') } while (state.runs[0].status === 'running')
    console.log(JSON.stringify(state))
    process.exit(0)`
  const { output, error } = await command([process.execPath, '-e', script], {
    env: { ...process.env, HOME: directory, STACKS_DESKTOP_DATA_DIR: directory, STACKS_DESKTOP_RESOURCES: JSON.stringify({ 'buddy-cli': join(directory, 'buddy-cli') }), BUDDY_PROJECTS_FILE: join(directory, 'projects.json'), GITHUB_TOKEN: 'none' },
  })
  expect(error).toBe('')
  const state = JSON.parse(output) as { problem: string, runs: Array<{ status: string, output: string }> }

  expect(state.problem).toContain('runs.json.bak')
  expect(state.runs).toEqual([expect.objectContaining({ status: 'cancelled', output: expect.stringContaining('scanning') })])
  rmSync(directory, { recursive: true, force: true })
})
