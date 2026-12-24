import type { ReviewFinding, ReviewResult } from '../src/review/findings'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseUnifiedDiff } from '../src/review/diff'
import {
  applySuggestion,
  collectLocalDiff,
  countBySeverity,
  diffArgsFor,
  formatAgent,
  formatGithub,
  formatPretty,
  formatReview,
  REVIEW_FORMATS,
  shouldFail,
} from '../src/review/local'

function finding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    path: 'src/app.ts',
    line: 10,
    severity: 'major',
    category: 'correctness',
    message: 'This can be undefined',
    ...overrides,
  }
}

function result(overrides: Partial<ReviewResult> = {}): ReviewResult {
  return {
    summary: 'Adds a handler.',
    walkthrough: [],
    findings: [],
    effort: 2,
    omittedFiles: [],
    ...overrides,
  }
}

describe('diff modes', () => {
  it('success case - staged reviews the index', () => {
    expect(diffArgsFor('staged', 'main')).toContain('--cached')
  })

  it('success case - branch uses three-dot against the base', () => {
    // Three-dot is what this branch added, not what the base moved on to.
    expect(diffArgsFor('branch', 'main')).toContain('main...HEAD')
  })

  it('success case - working includes staged changes', () => {
    // A pre-commit review that ignored what you just staged would miss the
    // very changes you are about to commit.
    expect(diffArgsFor('working', 'main')).toContain('HEAD')
    expect(diffArgsFor('working', 'main')).not.toContain('--cached')
  })
})

describe('collecting a local diff', () => {
  const cli = resolve(import.meta.dir, '../bin/cli.ts')
  const SECRET = `const token = 'ghp_${'0123456789abcdefghijklmnopqrstuvwxyzAB'}'\n`
  let root: string

  /** Run a command in the repository, without any AI key or CI context. */
  const run = (cmd: string[], cwd = root) => {
    const keep = ['PATH', 'HOME', 'TMPDIR']
    const child = Bun.spawnSync({
      cmd,
      cwd,
      env: { ...Object.fromEntries(keep.map(name => [name, process.env[name]])), GIT_CONFIG_GLOBAL: '/dev/null' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
  }
  const git = (...args: string[]) => run(['git', '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args])
  const changed = async () => parseUnifiedDiff(await collectLocalDiff('working', 'main', root)).files.map(file => file.path)

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'buddy-local-')))
    git('init', '-q', '-b', 'main')
    await Bun.write(join(root, 'src/a.ts'), 'export const a = 1\n')
    git('add', '.')
    git('commit', '-qm', 'first')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('success case - includes untracked files without staging them', async () => {
    await Bun.write(join(root, 'src/a.ts'), 'export const a = 2\n')
    await Bun.write(join(root, 'src/new.ts'), SECRET)
    await Bun.write(join(root, '.gitignore'), 'ignored.ts\n')
    await Bun.write(join(root, 'ignored.ts'), SECRET)

    expect((await changed()).sort()).toEqual(['.gitignore', 'src/a.ts', 'src/new.ts'])
    expect(git('status', '--porcelain').stdout).toContain('?? src/new.ts')
  })

  it.each(['diff.noprefix', 'diff.mnemonicPrefix', 'diff.relative'])('edge case - reads the same with %s set', async (setting) => {
    git('config', setting, 'true')
    await Bun.write(join(root, 'src/a.ts'), 'export const a = 2\n')

    expect(await changed()).toEqual(['src/a.ts'])
    expect(parseUnifiedDiff(await collectLocalDiff('working', 'main', join(root, 'src'))).files).toHaveLength(1)
  })

  const review = (...flags: string[]) => {
    const { code, stdout } = run([process.execPath, cli, 'review', '--light', '--format', 'json', ...flags])
    return { code, findings: (JSON.parse(stdout) as { findings: Array<{ path: string }> }).findings.map(finding => finding.path) }
  }

  it('success case - reviews what is staged, not what is on disk', async () => {
    await Bun.write(join(root, 'src/staged.ts'), SECRET)
    git('add', '.')
    // Cleaned up on disk, but the commit would still have it.
    await Bun.write(join(root, 'src/staged.ts'), 'export const clean = 1\n')
    expect(review('--staged', '--fail-on', 'major')).toEqual({ code: 1, findings: ['src/staged.ts'] })

    git('add', '.')
    await Bun.write(join(root, 'src/staged.ts'), SECRET)
    expect(review('--staged', '--fail-on', 'major')).toEqual({ code: 0, findings: [] })
  }, 20_000)

  it('success case - reviews what a branch has committed', async () => {
    git('checkout', '-qb', 'feature')
    await Bun.write(join(root, 'src/committed.ts'), SECRET)
    git('add', '.')
    git('commit', '-qm', 'second')
    await rm(join(root, 'src/committed.ts'))

    expect(review('--branch', '--base', 'main')).toEqual({ code: 0, findings: ['src/committed.ts'] })
  }, 20_000)

  it('failure case - does not blame a change for what was there before', async () => {
    await Bun.write(join(root, 'src/old.ts'), `${SECRET}${'\n'.repeat(20)}`)
    git('add', '.')
    git('commit', '-qm', 'old secret')
    await Bun.write(join(root, 'src/old.ts'), `${SECRET}${'\n'.repeat(20)}export const b = 1\n`)

    expect(review('--fail-on', 'major')).toEqual({ code: 0, findings: [] })
  }, 20_000)

  it('edge case - works before the first commit', async () => {
    await rm(join(root, '.git'), { recursive: true })
    git('init', '-q')

    expect(await changed()).toEqual(['src/a.ts'])
  })

  it('edge case - a machine-readable review of no changes is still a report', () => {
    const report = JSON.parse(run([process.execPath, cli, 'review', '--light', '--format', 'json']).stdout)

    expect([report.findings, report.summary]).toEqual([[], 'No changes to review.'])
  })

  it('success case - the command runs the analyzers when there is no API key', async () => {
    await Bun.write(join(root, 'src/new.ts'), SECRET)

    const { code, stdout } = run([process.execPath, cli, 'review', '--format', 'json', '--fail-on', 'major'], join(root, 'src'))

    expect(JSON.parse(stdout).findings).toEqual([expect.objectContaining({ path: 'src/new.ts', tool: 'secret-scan' })])
    expect(code).toBe(1)
  })

  it('failure case - the command refuses when a provider was chosen but has no key', async () => {
    await Bun.write(join(root, 'buddy.config.json'), JSON.stringify({ ai: { provider: 'anthropic' } }))

    const { code, stdout, stderr } = run([process.execPath, cli, 'review'])

    expect(code).toBe(1)
    expect(stdout + stderr).toContain('No API key for the configured provider, anthropic')
  })
})

describe('pretty output', () => {
  it('success case - groups findings by file', () => {
    const output = formatPretty(result({
      findings: [
        finding({ path: 'b.ts', line: 2 }),
        finding({ path: 'a.ts', line: 1 }),
        finding({ path: 'a.ts', line: 3 }),
      ],
    }))

    expect(output).toContain('a.ts')
    expect(output).toContain('b.ts')
    expect(output).toContain('3 finding(s)')
  })

  it('success case - orders findings within a file by line', () => {
    const output = formatPretty(result({
      findings: [finding({ line: 30, message: 'later' }), finding({ line: 5, message: 'earlier' })],
    }))

    expect(output.indexOf('earlier')).toBeLessThan(output.indexOf('later'))
  })

  it('success case - names the tool that produced a finding', () => {
    expect(formatPretty(result({ findings: [finding({ tool: 'shellcheck' })] }))).toContain('[shellcheck]')
  })

  it('success case - says plainly when there is nothing to report', () => {
    expect(formatPretty(result())).toContain('Nothing to report')
  })

  it('success case - reports files that were not reviewed', () => {
    // Silence would read as "reviewed and clean".
    expect(formatPretty(result({ omittedFiles: ['bun.lock'] }))).toContain('bun.lock')
  })
})

describe('github annotation output', () => {
  it('success case - maps severity onto annotation levels', () => {
    const output = formatGithub(result({
      findings: [finding({ severity: 'critical' }), finding({ severity: 'nit', line: 2 })],
    }))

    expect(output).toContain('::error file=src/app.ts,line=10::')
    expect(output).toContain('::warning file=src/app.ts,line=2::')
  })

  it('success case - escapes newlines and percent signs', () => {
    // An unescaped newline truncates the annotation at that point.
    const output = formatGithub(result({ findings: [finding({ message: 'a\nb 50% off' })] }))

    expect(output).toContain('a%0Ab 50%25 off')
    expect(output.split('\n')).toHaveLength(1)
  })

  it('edge case - no findings produces no annotations', () => {
    expect(formatGithub(result())).toBe('')
  })
})

describe('agent output', () => {
  it('success case - reads as an instruction, not a report', () => {
    const output = formatAgent(result({ findings: [finding()] }))

    expect(output).toContain('Fix the code review findings')
    expect(output).toContain('src/app.ts:10')
  })

  it('success case - tells the agent not to refactor beyond the findings', () => {
    expect(formatAgent(result({ findings: [finding()] }))).toContain('Do not refactor')
  })

  it('success case - gives the agent permission to disagree', () => {
    // An agent that mechanically applies a wrong finding is worse than one
    // that pushes back.
    expect(formatAgent(result({ findings: [finding()] }))).toContain('disagree')
  })

  it('success case - passes suggestions through', () => {
    const output = formatAgent(result({ findings: [finding({ suggestion: 'const x = y ?? 1' })] }))

    expect(output).toContain('const x = y ?? 1')
  })

  it('edge case - a clean review says so without instructions', () => {
    expect(formatAgent(result())).toContain('nothing to fix')
  })
})

describe('format dispatch', () => {
  it('success case - json output round-trips', () => {
    const output = formatReview(result({ findings: [finding()] }), 'json')

    expect(JSON.parse(output).findings).toHaveLength(1)
  })

  it('success case - every advertised format renders', () => {
    for (const format of REVIEW_FORMATS)
      expect(formatReview(result({ findings: [finding()] }), format).length).toBeGreaterThan(0)
  })
})

describe('applying suggestions', () => {
  it('success case - replaces exactly the flagged line', () => {
    expect(applySuggestion('a\nb\nc', 2, 'B')).toBe('a\nB\nc')
  })

  it('success case - a multi-line suggestion expands in place', () => {
    expect(applySuggestion('a\nb\nc', 2, 'x\ny')).toBe('a\nx\ny\nc')
  })

  it('failure case - an out-of-range line is refused', () => {
    // The file moved since the review; writing anyway would corrupt an
    // unrelated line.
    expect(applySuggestion('a\nb', 5, 'x')).toBeNull()
    expect(applySuggestion('a\nb', 0, 'x')).toBeNull()
  })
})

describe('failure thresholds', () => {
  it('success case - a finding at the threshold fails', () => {
    expect(shouldFail([finding({ severity: 'major' })], 'major')).toBe(true)
  })

  it('success case - a finding above the threshold fails', () => {
    expect(shouldFail([finding({ severity: 'critical' })], 'major')).toBe(true)
  })

  it('failure case - findings below the threshold pass', () => {
    expect(shouldFail([finding({ severity: 'minor' }), finding({ severity: 'nit' })], 'major')).toBe(false)
  })

  it('edge case - no findings never fails', () => {
    expect(shouldFail([], 'nit')).toBe(false)
  })
})

describe('severity counting', () => {
  it('success case - counts each severity present', () => {
    const counts = countBySeverity([
      finding({ severity: 'major' }),
      finding({ severity: 'major' }),
      finding({ severity: 'nit' }),
    ])

    expect(counts).toEqual({ major: 2, nit: 1 })
  })
})
