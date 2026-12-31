import type { AiClient, AiCompletionRequest, AiResponse } from '../src/ai/types'
import type { ReviewFinding } from '../src/review/findings'
import type { ReviewStateInput } from '../src/review/marker'
import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseUnifiedDiff, renderDiffForReview } from '../src/review/diff'
import { defaultIncludePath, reviewDiff } from '../src/review/engine'
import { fingerprint, validateFindings } from '../src/review/findings'
import { collectLocalDiff } from '../src/review/local'
import {
  emptyReviewState,
  latestReviewState,
  needsReview,
  neutralizeMarkers,
  parseReviewState,
  serializeReviewState,
} from '../src/review/marker'
import { prepareReview, renderFinding } from '../src/review/poster'
import { patchHash, trackFinding, unreportedFindings } from '../src/review/tracking'

const SAMPLE_DIFF = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,6 +10,8 @@ export function start() {
   const config = load()
   const server = createServer()
+  const token = process.env.SECRET
+  console.log(token)
   server.listen(3000)
   return server
 }
diff --git a/bun.lock b/bun.lock
index 3333333..4444444 100644
--- a/bun.lock
+++ b/bun.lock
@@ -1,3 +1,3 @@
-  "typescript": "5.8.2"
+  "typescript": "5.8.3"
`

/** The sample diff's files, for reading the lines findings point at. */
const FILES = new Map(parseUnifiedDiff(SAMPLE_DIFF).files.map(file => [file.path, file]))

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    path: 'src/app.ts',
    line: 12,
    severity: 'major',
    category: 'security',
    message: 'Secret is logged to stdout',
    ...overrides,
  }
}

/** An AI client returning one scripted structured response. */
function scriptedClient(json: unknown): AiClient & { requests: AiCompletionRequest[] } {
  const requests: AiCompletionRequest[] = []
  return {
    provider: 'anthropic',
    model: 'test-model',
    tokensUsed: 0,
    requests,
    async complete(request): Promise<AiResponse> {
      requests.push(request)
      return {
        text: JSON.stringify(json),
        toolCalls: [],
        json,
        stopReason: 'end',
        usage: { inputTokens: 10, outputTokens: 5 },
        model: 'test-model',
      }
    },
  }
}

describe('incomplete reviews', () => {
  const client = (response: Partial<AiResponse>): AiClient => ({
    ...scriptedClient(undefined),
    complete: async () => ({
      text: '',
      toolCalls: [],
      stopReason: 'end',
      usage: { inputTokens: 1, outputTokens: 1 },
      model: 'test-model',
      ...response,
    }),
  })

  // Each of these used to come back as an empty review: posted as clean, and
  // recorded so the commit was never looked at again.
  it.each([
    ['a refusal', { stopReason: 'refusal' as const }, 'declined'],
    ['a truncated answer', { stopReason: 'max_tokens' as const, json: { summary: 'a', findings: [] } }, 'cut off'],
    ['an empty answer', {}, 'no findings list'],
    ['an answer without findings', { json: { summary: 'Looks fine' } }, 'no findings list'],
  ])('failure case - %s is not a clean review', async (_name, response, message) => {
    await expect(reviewDiff(client(response), { diff: SAMPLE_DIFF })).rejects.toThrow(message)
  })

  it('edge case - a summary-only review needs no findings', async () => {
    const result = await reviewDiff(client({ json: { summary: 'Adds logging' } }), { diff: SAMPLE_DIFF, summaryOnly: true })

    expect(result.summary).toBe('Adds logging')
  })
})

describe('diff parsing', () => {
  it('success case - finds changed files and their status', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF)

    expect(parsed.files.map(file => file.path)).toEqual(['src/app.ts', 'bun.lock'])
    expect(parsed.files[0].status).toBe('modified')
  })

  it('success case - maps commentable lines on the head side', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF)
    const lines = parsed.files[0].commentableLines

    // The hunk starts at line 10; the two added lines land at 12 and 13.
    expect(lines.has(12)).toBe(true)
    expect(lines.has(13)).toBe(true)
    expect(lines.has(999)).toBe(false)
  })

  it('success case - counts changed lines', () => {
    expect(parseUnifiedDiff(SAMPLE_DIFF).changedLines).toBe(4)
  })

  it('edge case - detects added and deleted files', () => {
    const diff = `diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+export const a = 1
+export const b = 2
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1,1 +0,0 @@
-export const old = true
`
    const parsed = parseUnifiedDiff(diff)

    expect(parsed.files[0].status).toBe('added')
    expect(parsed.files[1].status).toBe('deleted')
  })

  it('edge case - detects renames', () => {
    const diff = 'diff --git a/old.ts b/new.ts\nsimilarity index 95%\n--- a/old.ts\n+++ b/new.ts\n'
    const parsed = parseUnifiedDiff(diff)

    expect(parsed.files[0]).toMatchObject({ path: 'new.ts', previousPath: 'old.ts', status: 'renamed' })
  })

  it('success case - reads names from the lines git writes them on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'buddy-diff-'))
    const git = (...args: string[]): void => {
      const { exitCode, stderr } = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { cwd: root, env: process.env })
      expect([exitCode, stderr.toString()]).toEqual([0, expect.any(String)])
    }
    const text = (start: string): string => `${start}\n${Array.from({ length: 8 }, (_, index) => `${start} line ${index}`).join('\n')}\n`
    try {
      git('init', '--quiet')
      for (const name of ['plain.txt', 'with space.txt', 'run.sh', 'kept b/x.txt', 'say "hi".txt'])
        await Bun.write(join(root, name), text(name))
      await Bun.write(join(root, 'image.dat'), new Uint8Array([1, 0, 2]))
      symlinkSync('plain.txt', join(root, 'link'))
      git('add', '.')
      git('commit', '--quiet', '-m', 'one')

      mkdirSync(join(root, 'new b'))
      renameSync(join(root, 'plain.txt'), join(root, 'new b', 'moved.txt'))
      renameSync(join(root, 'with space.txt'), join(root, 'now "quoted".txt'))
      await Bun.write(join(root, 'now "quoted".txt'), `${text('with space.txt')}more\n`)
      await Bun.write(join(root, 'kept b/x.txt'), `${text('kept b/x.txt')}more\n`)
      rmSync(join(root, 'say "hi".txt'))
      await Bun.write(join(root, 'image.dat'), new Uint8Array([1, 0, 3]))
      chmodSync(join(root, 'run.sh'), 0o755)
      rmSync(join(root, 'link'))
      symlinkSync('elsewhere', join(root, 'link'))
      git('add', '.')

      const { files } = parseUnifiedDiff(await collectLocalDiff('staged', 'main', root))
      const summary = files.map(({ path, previousPath, status, note, unavailable }) => ({ path, previousPath, status, note, isShown: unavailable === undefined }))
      expect(summary.sort((a, b) => a.path < b.path ? -1 : 1)).toEqual([
        { path: 'image.dat', previousPath: undefined, status: 'modified', note: undefined, isShown: false },
        { path: 'kept b/x.txt', previousPath: undefined, status: 'modified', note: undefined, isShown: true },
        { path: 'link', previousPath: undefined, status: 'modified', note: 'symbolic link', isShown: true },
        { path: 'new b/moved.txt', previousPath: 'plain.txt', status: 'renamed', note: undefined, isShown: true },
        { path: 'now "quoted".txt', previousPath: 'with space.txt', status: 'renamed', note: undefined, isShown: true },
        { path: 'run.sh', previousPath: undefined, status: 'modified', note: 'mode changed from 100644 to 100755', isShown: true },
        { path: 'say "hi".txt', previousPath: undefined, status: 'deleted', note: undefined, isShown: true },
      ])
      expect(renderDiffForReview({ files, changedLines: 0 }).omitted).toEqual(['image.dat'])
      expect(renderDiffForReview({ files, changedLines: 0 }).text).toContain('--- run.sh (modified, mode changed from 100644 to 100755) ---')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('edge case - decodes escaped names, and never credits one file with the next one\'s lines', () => {
    const { files } = parseUnifiedDiff([
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git "a/caf\\303\\251 \\360\\237\\230\\200.ts" "b/caf\\303\\251 \\360\\237\\230\\200.ts"',
      '--- "a/caf\\303\\251 \\360\\237\\230\\200.ts"',
      '+++ "b/caf\\303\\251 \\360\\237\\230\\200.ts"',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git unreadable',
      '@@ -5 +5 @@',
      '-a',
      '+b',
      'diff --git "a/x\\ty 😀" "b/x\\ty 😀"',
      'new file mode 100755',
    ].join('\n'))
    expect(files.map(({ path, commentableLines, unavailable, note }) => [path, [...commentableLines], unavailable, note])).toEqual([
      ['a.ts', [1], undefined, undefined],
      ['café 😀.ts', [1], undefined, undefined],
      ['unreadable', [5], 'its name could not be read', undefined],
      ['x\ty 😀', [], undefined, 'executable'],
    ])
  })

  it('edge case - returns nothing for an empty diff', () => {
    expect(parseUnifiedDiff('').files).toEqual([])
  })
})

describe('diff filtering', () => {
  it('success case - excludes lock files from review', () => {
    // Lock files are most of a dependency PR's diff and hold no decisions.
    expect(defaultIncludePath('bun.lock')).toBe(false)
    expect(defaultIncludePath('package-lock.json')).toBe(false)
    expect(defaultIncludePath('dist/index.js')).toBe(false)
    expect(defaultIncludePath('src/app.ts')).toBe(true)
  })

  it('success case - reports what it left out rather than dropping it silently', () => {
    const rendered = renderDiffForReview(parseUnifiedDiff(SAMPLE_DIFF), { include: defaultIncludePath })

    expect(rendered.files.map(file => file.path)).toEqual(['src/app.ts'])
    expect(rendered.omitted).toEqual(['bun.lock'])
  })

  const added = (path: string, lines: number): string =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines} @@\n${'+x\n'.repeat(lines)}`

  it('success case - gives a large file whatever the others leave', () => {
    const rendered = renderDiffForReview(parseUnifiedDiff(added('big.ts', 300) + added('small.ts', 3)), { maxCharsPerFile: 500 })

    expect(rendered.text).toContain('  300 +x')
    expect(rendered.partial).toEqual([])
  })

  it('edge case - cuts a file that does not fit at the end of a line, and says so', () => {
    const rendered = renderDiffForReview(parseUnifiedDiff(added('big.ts', 5000) + added('small.ts', 3)), { maxCharsPerFile: 500, maxTotalChars: 1000 })

    expect(rendered.partial).toEqual(['big.ts'])
    expect(rendered.files.map(file => file.path)).toEqual(['big.ts', 'small.ts'])
    expect(rendered.text).toMatch(/\+x\n… \[the rest of this file's changes are not shown\]/)
  })

  it('success case - numbers each line as the new version of the file does', () => {
    const { text } = renderDiffForReview(parseUnifiedDiff(
      'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -8,3 +9,3 @@\n keep\n-old\n+new\n last\n',
    ))

    expect(text.split('\n').slice(2)).toEqual(['    9  keep', '      -old', '   10 +new', '   11  last'])
  })
})

describe('finding validation', () => {
  const anchors = new Map([['src/app.ts', new Set([12, 13])]])

  it('success case - keeps a finding anchored to a changed line', () => {
    const { valid, dropped } = validateFindings([makeFinding()], anchors)

    expect(valid).toHaveLength(1)
    expect(dropped).toHaveLength(0)
  })

  it('failure case - sets apart a finding on a line the diff does not touch', () => {
    // Relocating it would present a guess as a located defect.
    const { valid, unplaced, dropped } = validateFindings([makeFinding({ line: 500 })], anchors)

    expect(valid).toHaveLength(0)
    expect(unplaced).toHaveLength(1)
    expect(dropped).toHaveLength(0)
  })

  it('failure case - drops a finding on a file that is not in the diff', () => {
    const { valid } = validateFindings([makeFinding({ path: 'other.ts' })], anchors)

    expect(valid).toHaveLength(0)
  })

  it('success case - orders findings by severity', () => {
    const findings = [
      makeFinding({ severity: 'nit', line: 12 }),
      makeFinding({ severity: 'critical', line: 13, message: 'crit' }),
      makeFinding({ severity: 'minor', line: 12, message: 'min' }),
    ]

    const { valid } = validateFindings(findings, anchors)

    expect(valid.map(finding => finding.severity)).toEqual(['critical', 'minor', 'nit'])
  })
})

describe('finding fingerprints', () => {
  it('success case - is stable when only the line moves', () => {
    // An unrelated edit above a finding must not make it look new.
    expect(fingerprint(makeFinding({ line: 12 }))).toBe(fingerprint(makeFinding({ line: 40 })))
  })

  it('success case - differs by file, category and message', () => {
    expect(fingerprint(makeFinding())).not.toBe(fingerprint(makeFinding({ path: 'other.ts' })))
    expect(fingerprint(makeFinding())).not.toBe(fingerprint(makeFinding({ category: 'style' })))
    expect(fingerprint(makeFinding())).not.toBe(fingerprint(makeFinding({ message: 'different' })))
  })

  it('success case - skips findings already reported', () => {
    const known = [trackFinding(makeFinding(), FILES)]

    expect(unreportedFindings([makeFinding({ line: 99 })], known, FILES)).toHaveLength(0)
  })

  it('success case - recognises a reworded finding on the same line of code', () => {
    const known = [trackFinding(makeFinding(), FILES)]

    expect(unreportedFindings([makeFinding({ message: 'The secret ends up in stdout' })], known, FILES)).toHaveLength(0)
    expect(unreportedFindings([makeFinding({ message: 'other', category: 'performance' })], known, FILES)).toHaveLength(1)
    expect(unreportedFindings([makeFinding({ message: 'other', line: 11 })], known, FILES)).toHaveLength(1)
  })

  it('edge case - raises a resolved finding again, but not a dismissed one', () => {
    const tracked = trackFinding(makeFinding(), FILES)

    expect(unreportedFindings([makeFinding()], [{ ...tracked, status: 'resolved' }], FILES)).toHaveLength(1)
    expect(unreportedFindings([makeFinding()], [{ ...tracked, status: 'dismissed' }], FILES)).toHaveLength(0)
  })

  it('success case - deduplicates within one batch', () => {
    expect(unreportedFindings([makeFinding(), makeFinding({ line: 13 })], [], FILES)).toHaveLength(1)
  })
})

describe('review state marker', () => {
  const state = (overrides: Partial<ReviewStateInput> = {}): ReviewStateInput => ({
    reviewedSha: 'abc123',
    reviewedAt: '2026-08-14T00:00:00.000Z',
    findings: [trackFinding(makeFinding(), FILES)],
    files: { 'src/app.ts': 'hash' },
    ...overrides,
  })

  it('success case - round-trips', () => {
    const written = state({ paused: true })

    expect(parseReviewState(`summary\n\n${serializeReviewState(written)}`)).toEqual({ schemaVersion: 2, ...written })
  })

  it('success case - the newest comment wins', () => {
    const bodies = [state({ reviewedSha: 'old' }), state({ reviewedSha: 'new' })].map(serializeReviewState)

    expect(latestReviewState([...bodies, 'a later comment without state'])?.reviewedSha).toBe('new')
    expect(latestReviewState([])).toBeNull()
  })

  it('failure case - ignores a marker that does not end the comment', () => {
    // Buddy only ever writes one last, so anything after it means it was quoted.
    expect(parseReviewState(`${serializeReviewState(state())}\nand some text`)).toBeNull()
  })

  it('failure case - text Buddy quotes cannot pass for state', () => {
    const forged = serializeReviewState(state())

    expect(parseReviewState(neutralizeMarkers(forged))).toBeNull()
    expect(neutralizeMarkers('<!-- buddy:manifest v1 -->')).toBe('<!-- buddy:manifest v1 -->')
  })

  it('failure case - returns null for a body without readable state', () => {
    expect(parseReviewState('just a comment')).toBeNull()
    expect(parseReviewState('<!-- buddy:review v2\n{bad\n-->')).toBeNull()
    expect(parseReviewState('<!-- buddy:review v1\n{"reviewedSha":"x"}\n-->')).toBeNull()
  })

  it('success case - a new commit needs review, a paused pull request does not', () => {
    expect(needsReview(state(), 'new')).toBe(true)
    expect(needsReview(state(), 'abc123')).toBe(false)
    expect(needsReview(state({ paused: true }), 'new')).toBe(false)
  })

  it('edge case - text cannot close the comment early', () => {
    const finding = { ...trackFinding(makeFinding(), FILES), message: 'bad --> comment <!-- here' }

    expect(parseReviewState(serializeReviewState(state({ findings: [finding] })))?.findings).toEqual([finding])
  })

  it('edge case - drops resolved findings and file hashes before open findings', () => {
    const many = (status: 'open' | 'resolved', count: number) => Array.from({ length: count }, (_, index) => ({
      ...trackFinding(makeFinding({ message: `${status} ${index} ${'x'.repeat(140)}` }), FILES),
      status,
    }))
    const rendered = serializeReviewState(state({ findings: [...many('resolved', 200), ...many('open', 50)] }))
    const read = parseReviewState(rendered)

    expect(rendered.length).toBeLessThanOrEqual(24_000)
    expect(read?.findings).toHaveLength(50)
    expect(read?.files).toEqual({ 'src/app.ts': 'hash' })
  })

  it('edge case - keeps the most severe when even the open findings do not fit', () => {
    const findings = Array.from({ length: 300 }, (_, index) => ({
      ...trackFinding(makeFinding({ message: `${index} ${'x'.repeat(140)}` }), FILES),
      severity: index === 299 ? 'critical' as const : 'nit' as const,
    }))
    const rendered = serializeReviewState(state({ findings }))

    expect(rendered.length).toBeLessThanOrEqual(24_000)
    expect(parseReviewState(rendered)?.findings[0]?.severity).toBe('critical')
  })
})

describe('patch hashes', () => {
  const hashOf = (diff: string): string => patchHash(parseUnifiedDiff(diff).files[0]!)

  it('success case - ignores a rebase that only moves the hunk', () => {
    expect(hashOf(SAMPLE_DIFF.replace('@@ -10,6 +10,8 @@', '@@ -50,6 +50,8 @@'))).toBe(hashOf(SAMPLE_DIFF))
  })

  it('success case - changes with the code', () => {
    expect(hashOf(SAMPLE_DIFF.replace('SECRET', 'TOKEN'))).not.toBe(hashOf(SAMPLE_DIFF))
  })
})

describe('review rendering', () => {
  it('success case - renders a finding with severity and category', () => {
    const body = renderFinding(makeFinding())

    expect(body).toContain('major')
    expect(body).toContain('security')
    expect(body).toContain('Secret is logged to stdout')
  })

  it('success case - renders a committable suggestion block', () => {
    const body = renderFinding(makeFinding({ suggestion: 'const token = redact(process.env.SECRET)' }))

    expect(body).toContain('```suggestion')
    expect(body).toContain('const token = redact')
  })

  it('failure case - what a model wrote notifies nobody and closes nothing', () => {
    const { body, comments } = prepareReview({
      summary: 'Fixes #12, says @alice.',
      walkthrough: [{ path: 'a.ts', description: 'By @alice for #12' }],
      findings: [makeFinding({ message: 'Ask @alice about #12.', suggestion: '@Injectable() // #1' })],
      effort: 1,
      omittedFiles: [],
    })
    expect(comments[0]!.body).toContain('Ask `@alice` about `#12`.')
    expect(comments[0]!.body).toContain('\n@Injectable() // #1\n')
    expect(body).toContain('Fixes `#12`, says `@alice`.')
    expect(body).not.toMatch(/(?<!`)@alice|(?<!`)#12/)
  })

  it('success case - renders a suggestion that deletes the lines', () => {
    expect(renderFinding(makeFinding({ suggestion: '' }))).toEndWith('\n\n```suggestion\n```')
    expect(renderFinding(makeFinding({ suggestion: '\n' }))).toEndWith('\n\n```suggestion\n\n```')
    expect(renderFinding(makeFinding({ suggestion: '' }), { suggestions: false })).toEndWith('Suggested fix: delete this.')
  })

  it('success case - a finding about several lines is one comment on all of them', () => {
    const { valid } = validateFindings([
      makeFinding({ line: 2, endLine: 4, suggestion: 'x' }),
      makeFinding({ line: 3, endLine: 3, suggestion: 'x' }),
      // The diff does not show line 5, so nothing can be said to replace it.
      makeFinding({ line: 4, endLine: 5, suggestion: 'x' }),
    ], new Map([[makeFinding().path, new Set([2, 3, 4])]]))
    expect(valid.map(({ line, endLine, suggestion }) => [line, endLine, suggestion])).toEqual([[2, 4, 'x'], [3, undefined, 'x'], [4, undefined, undefined]])

    const { comments } = prepareReview({ summary: 's', walkthrough: [], findings: valid, effort: 1, omittedFiles: [] })
    expect(comments.map(({ line, startLine }) => [startLine, line])).toEqual([[2, 4], [undefined, 3], [undefined, 4]])
  })

  it('success case - omits the suggestion block when there is no mechanical fix', () => {
    expect(renderFinding(makeFinding())).not.toContain('```suggestion')
  })

  it('success case - builds a review with inline comments and state', () => {
    const prepared = prepareReview(
      { summary: 'Adds logging.', walkthrough: [], findings: [makeFinding()], effort: 2, omittedFiles: [] },
      { state: { ...emptyReviewState(), reviewedSha: 'sha123' } },
    )

    expect(prepared.comments).toHaveLength(1)
    expect(prepared.comments[0]).toMatchObject({ path: 'src/app.ts', line: 12, side: 'RIGHT' })
    expect(parseReviewState(prepared.body)?.reviewedSha).toBe('sha123')
  })

  it('success case - says so plainly when nothing was found', () => {
    const prepared = prepareReview(
      { summary: 'Routine bump.', walkthrough: [], findings: [], effort: 1, omittedFiles: [] },
      {},
    )

    expect(prepared.body).toContain('**Findings:** none.')
    expect(prepared.event).toBe('COMMENT')
  })

  it('success case - reports omitted files rather than implying full coverage', () => {
    const prepared = prepareReview(
      { summary: 's', walkthrough: [], findings: [], effort: 1, omittedFiles: ['bun.lock'] },
      {},
    )

    expect(prepared.body).toContain('1 file(s) not reviewed')
    expect(prepared.body).toContain('bun.lock')
  })

  it('success case - requests changes only when configured and warranted', () => {
    const critical = { summary: 's', walkthrough: [], findings: [makeFinding({ severity: 'critical' as const })], effort: 3, omittedFiles: [] }

    expect(prepareReview(critical, { requestChangesOn: 'critical' }).event).toBe('REQUEST_CHANGES')
    expect(prepareReview(critical, {}).event).toBe('COMMENT')
    expect(prepareReview(
      { ...critical, findings: [makeFinding({ severity: 'minor' as const })] },
      { requestChangesOn: 'critical' },
    ).event).toBe('COMMENT')
  })

  it('edge case - escapes table-breaking characters in the walkthrough', () => {
    const prepared = prepareReview(
      { summary: 's', walkthrough: [{ path: 'a|b.ts', description: 'fixes #123' }], findings: [], effort: 1, omittedFiles: [] },
      {},
    )

    expect(prepared.body).toContain('a\\|b.ts')
    // A bare #123 would notify an unrelated issue.
    expect(prepared.body).not.toContain('fixes #123')
  })
})

describe('reviewDiff', () => {
  it('success case - returns validated findings from the model', async () => {
    const ai = scriptedClient({
      summary: 'Adds a debug log that prints a secret.',
      effort: 2,
      walkthrough: [{ path: 'src/app.ts', description: 'Adds logging' }],
      findings: [{
        path: 'src/app.ts',
        line: 13,
        severity: 'major',
        category: 'security',
        message: 'Logs a secret to stdout',
      }],
    })

    const result = await reviewDiff(ai, { diff: SAMPLE_DIFF })

    expect(result.summary).toContain('secret')
    expect(result.findings).toHaveLength(1)
    expect(result.effort).toBe(2)
  })

  it('failure case - discards a hallucinated anchor', async () => {
    const ai = scriptedClient({
      summary: 's',
      effort: 1,
      walkthrough: [],
      findings: [{ path: 'src/nonexistent.ts', line: 5, severity: 'major', category: 'x', message: 'y' }],
    })

    const result = await reviewDiff(ai, { diff: SAMPLE_DIFF })

    expect(result.findings).toHaveLength(0)
  })

  it('success case - does not send excluded files to the model', async () => {
    const ai = scriptedClient({ summary: 's', effort: 1, walkthrough: [], findings: [] })

    await reviewDiff(ai, { diff: SAMPLE_DIFF })

    const prompt = ai.requests[0].messages[0].content
    expect(prompt).toContain('src/app.ts')
    expect(prompt).not.toContain('bun.lock')
  })

  it('success case - skips findings reported by an earlier review', async () => {
    const ai = scriptedClient({
      summary: 's',
      effort: 1,
      walkthrough: [],
      findings: [{ path: 'src/app.ts', line: 12, severity: 'major', category: 'security', message: 'Secret is logged to stdout' }],
    })

    const result = await reviewDiff(ai, {
      diff: SAMPLE_DIFF,
      reported: [trackFinding(makeFinding(), FILES)],
    })

    expect(result.findings).toHaveLength(0)
  })

  it('success case - summary-only mode reports no findings', async () => {
    const ai = scriptedClient({
      summary: 'A summary.',
      effort: 1,
      walkthrough: [],
      findings: [{ path: 'src/app.ts', line: 12, severity: 'major', category: 'x', message: 'y' }],
    })

    const result = await reviewDiff(ai, { diff: SAMPLE_DIFF, summaryOnly: true })

    expect(result.summary).toBe('A summary.')
    expect(result.findings).toHaveLength(0)
  })

  it('edge case - a diff of only excluded files reviews nothing', async () => {
    const ai = scriptedClient({ summary: 'unused', effort: 1, walkthrough: [], findings: [] })
    const lockOnly = SAMPLE_DIFF.slice(SAMPLE_DIFF.indexOf('diff --git a/bun.lock'))

    const result = await reviewDiff(ai, { diff: lockOnly })

    expect(result.findings).toHaveLength(0)
    expect(ai.requests).toHaveLength(0)
  })

  it('success case - merges analyzer findings with the model\'s own', async () => {
    const ai = scriptedClient({
      summary: 's',
      effort: 1,
      walkthrough: [],
      findings: [{ path: 'src/app.ts', line: 13, severity: 'minor', category: 'style', message: 'model finding' }],
    })

    const result = await reviewDiff(ai, {
      diff: SAMPLE_DIFF,
      analyzerFindings: [{
        path: 'src/app.ts',
        line: 12,
        severity: 'critical',
        category: 'secret-scan',
        message: 'analyzer finding',
        tool: 'secret-scan',
      }],
    })

    expect(result.findings).toHaveLength(2)
    // Analyzer findings carry their tool so the comment says where it came from.
    expect(result.findings.find(finding => finding.tool === 'secret-scan')).toBeTruthy()
  })

  it('failure case - an analyzer finding outside the diff is dropped too', async () => {
    // A linter reporting a line the diff does not touch is as unanchorable as
    // a model doing it.
    const ai = scriptedClient({ summary: 's', effort: 1, walkthrough: [], findings: [] })

    const result = await reviewDiff(ai, {
      diff: SAMPLE_DIFF,
      analyzerFindings: [{ path: 'src/app.ts', line: 900, severity: 'major', category: 'x', message: 'y', tool: 't' }],
    })

    expect(result.findings).toHaveLength(0)
  })

  it('success case - profile changes the instructions sent', async () => {
    const ai = scriptedClient({ summary: 's', effort: 1, walkthrough: [], findings: [] })

    await reviewDiff(ai, { diff: SAMPLE_DIFF, profile: 'assertive' })

    expect(ai.requests[0].system).toContain('less certain')
  })
})

describe('parseUnifiedDiff edge cases', () => {
  it('preserves line anchors across added ++ lines, removed -- lines, trailing newlines, and quoted paths', () => {
    const diff = [
      'diff --git "a/my dir/app.ts" "b/my dir/app.ts"',
      '--- "a/my dir/app.ts"',
      '+++ "b/my dir/app.ts"',
      '@@ -1,2 +1,3 @@',
      '---',
      '+++i;',
      '+const ok = true',
      ' const end = 1',
      '',
    ].join('\n')

    const parsed = parseUnifiedDiff(diff)
    expect(parsed.files).toHaveLength(1)
    expect(parsed.files[0].path).toBe('my dir/app.ts')
    // Line 1 = `++i;`, line 2 = `const ok = true`, line 3 = `const end = 1`
    // Trailing empty string after the hunk must NOT add phantom line 4.
    expect([...parsed.files[0].commentableLines]).toEqual([1, 2, 3])
    expect(parsed.changedLines).toBe(3)
  })
})
