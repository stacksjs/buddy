import type { ReviewFinding } from '../src/review/findings'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyFixes, applySuggestion } from '../src/review/apply'
import { parseUnifiedDiff } from '../src/review/diff'
import { Logger } from '../src/utils/logger'

describe('applySuggestion', () => {
  it.each([
    ['replaces exactly the flagged line', 'a\nb\nc', 2, 'B', undefined, 'a\nB\nc'],
    ['expands in place', 'a\nb\nc', 2, 'x\ny', undefined, 'a\nx\ny\nc'],
    ['replaces a range', 'a\nb\nc\nd\n', 2, 'x', 3, 'a\nx\nd\n'],
    ['takes the line break a model ends with for one', 'a\nb\n', 1, 'x\n', undefined, 'x\nb\n'],
    ['keeps an empty line that was asked for', 'a\nb\n', 1, '\n', undefined, '\nb\n'],
    ['deletes lines', 'a\nb\nc\n', 1, '', 2, 'c\n'],
    ['keeps Windows line endings', 'a\r\nb\r\nc', 2, 'x\ny', undefined, 'a\r\nx\r\ny\r\nc'],
    ['keeps a file without a final line break that way', 'a\r\nb', 2, 'x\ny\n', undefined, 'a\r\nx\r\ny'],
    ['deletes the last line only', 'a\nb', 2, '', undefined, 'a\n'],
  ])('success case - %s', (_, content, line, suggestion, endLine, expected) => {
    expect(applySuggestion(content, line, suggestion, endLine)).toBe(expected)
  })

  it('failure case - lines the file does not have are refused', () => {
    // The file moved since the review; writing anyway would corrupt an
    // unrelated line.
    expect(applySuggestion('a\nb', 5, 'x')).toBeNull()
    expect(applySuggestion('a\nb', 0, 'x')).toBeNull()
    expect(applySuggestion('a\nb\n', 3, 'x')).toBeNull()
    expect(applySuggestion('a\nb\n', 2, 'x', 3)).toBeNull()
    expect(applySuggestion('a\nb\n', 2, 'x', 1)).toBeNull()
    expect(applySuggestion('', 1, 'x')).toBeNull()
  })
})

describe('applyFixes', () => {
  let root: string
  const file = (): string => readFileSync(join(root, 'a.ts'), 'utf8')
  const finding = (line: number, suggestion: string | undefined, endLine?: number): ReviewFinding =>
    ({ path: 'a.ts', line, endLine, severity: 'major', category: 'correctness', message: 'm', suggestion })
  const { files } = parseUnifiedDiff('diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,4 @@\n+one\n+two\n+three\n+four\n')
  const apply = (findings: ReviewFinding[], approve = async (): Promise<boolean> => true): Promise<number> =>
    applyFixes(findings, files, { root, approve, logger: Logger.silent() })

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'buddy-apply-'))
    writeFileSync(join(root, 'a.ts'), 'one\ntwo\nthree\nfour\n')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('success case - applies several, whatever their order and length', async () => {
    expect(await apply([finding(1, '1\n1b'), finding(4, ''), finding(2, '2-3', 3)])).toBe(3)
    expect(file()).toBe('1\n1b\n2-3\n')
  })

  it('failure case - never applies two suggestions to the same line', async () => {
    expect(await apply([finding(2, 'first'), finding(2, 'second'), finding(1, 'both', 2)])).toBe(1)
    expect(file()).toBe('one\nfirst\nthree\nfour\n')
  })

  it('edge case - one that was declined leaves the line to the next', async () => {
    const answers = [false, true]
    expect(await apply([finding(2, 'first'), finding(2, 'second')], async () => answers.shift()!)).toBe(1)
    expect(file()).toBe('one\nsecond\nthree\nfour\n')
  })

  it('failure case - leaves code that is not what was reviewed alone', async () => {
    writeFileSync(join(root, 'a.ts'), 'one\ntwo\nTHREE\nfour\n')
    expect(await apply([finding(2, 'x', 3), { ...finding(1, 'x'), path: 'gone.ts' }, finding(1, undefined)])).toBe(0)
    expect(file()).toBe('one\ntwo\nTHREE\nfour\n')
  })
})
