import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  detectDiffRisks,
  formatWorkspaceDiffSummary,
  inferConventionalCommit,
  normalizeGitRenamePath,
  parseGitNumstat,
  parseGitStatusPorcelainZ,
  probeRuntimeToolchain,
  summarizeWorkspaceDiff,
} from '../src'

describe('git-summary', () => {
  it('parses numstat rows including renames and binary files', () => {
    const raw = [
      '12\t3\tpackages/server/src/git-summary.ts',
      '-\t-\tpublic/logo.png',
      '4\t2\tpackages/server/src/{old.ts => new.ts}',
      '1\t0\told-root.ts => new-root.ts',
    ].join('\n')
    expect(parseGitNumstat(raw)).toEqual([
      { path: 'packages/server/src/git-summary.ts', insertions: 12, deletions: 3, binary: false },
      { path: 'public/logo.png', insertions: 0, deletions: 0, binary: true },
      { path: 'packages/server/src/new.ts', insertions: 4, deletions: 2, binary: false },
      { path: 'new-root.ts', insertions: 1, deletions: 0, binary: false },
    ])
    expect(normalizeGitRenamePath('a/{b => c}/d.ts')).toBe('a/c/d.ts')
  })

  it('parses git status porcelain -z including renames and untracked files', () => {
    const raw = 'M  packages/server/src/index.ts\0R  new.ts\0old.ts\0?? scratch.txt\0'
    expect(parseGitStatusPorcelainZ(raw)).toEqual([
      { path: 'packages/server/src/index.ts', indexStatus: 'M', workTreeStatus: ' ' },
      { path: 'new.ts', indexStatus: 'R', workTreeStatus: ' ' },
      { path: 'scratch.txt', indexStatus: '?', workTreeStatus: '?' },
    ])
  })

  it('detects operational and security diff risks', () => {
    const risks = detectDiffRisks([
      { path: '.env.production', insertions: 2, deletions: 0, binary: false, staged: true, unstaged: false, untracked: false, status: 'A' },
      { path: '.env.example', insertions: 2, deletions: 0, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
      { path: 'pantry.lock', insertions: 10, deletions: 4, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
      { path: 'database/migrations/2026_create_foo.sql', insertions: 20, deletions: 0, binary: false, staged: true, unstaged: false, untracked: false, status: 'A' },
      { path: '.github/workflows/ci.yml', insertions: 5, deletions: 2, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
      { path: 'packages/server/src/huge.ts', insertions: 450, deletions: 100, binary: false, staged: false, unstaged: true, untracked: false, status: 'M' },
      { path: 'assets/icon.png', insertions: 0, deletions: 0, binary: true, staged: true, unstaged: false, untracked: false, status: 'A' },
    ])
    expect(risks.map(r => `${r.kind}:${r.path}`)).toEqual([
      'env-or-secret:.env.production',
      'lockfile:pantry.lock',
      'migration:database/migrations/2026_create_foo.sql',
      'workflow:.github/workflows/ci.yml',
      'large-file:packages/server/src/huge.ts',
      'binary-file:assets/icon.png',
    ])
  })

  it('infers conventional commit types and scopes from changed files', () => {
    expect(inferConventionalCommit([
      { path: 'packages/drivers/test/codex.test.ts', insertions: 5, deletions: 1, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
    ])).toEqual({ type: 'test', scope: 'drivers', prefix: 'test(drivers):' })

    expect(inferConventionalCommit([
      { path: 'docs/guide.md', insertions: 10, deletions: 2, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
    ])).toEqual({ type: 'docs', scope: null, prefix: 'docs:' })

    expect(inferConventionalCommit([
      { path: 'package.json', insertions: 1, deletions: 1, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
      { path: 'pantry.lock', insertions: 4, deletions: 2, binary: false, staged: true, unstaged: false, untracked: false, status: 'M' },
    ])).toEqual({ type: 'chore', scope: 'deps', prefix: 'chore(deps):' })
  })

  it('summarizes staged, unstaged, and untracked changes in a live git repository', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-git-summary-'))
    try {
      const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir })
      git('init', '-q')
      writeFileSync(join(dir, 'README.md'), 'hello\n')
      git('add', 'README.md')
      git('commit', '-qm', 'init')

      writeFileSync(join(dir, 'README.md'), 'hello\nworld\n')
      git('add', 'README.md')
      writeFileSync(join(dir, 'notes.txt'), 'untracked\n')

      const summary = summarizeWorkspaceDiff(dir)
      expect(summary.totals.filesChanged).toBe(2)
      expect(summary.totals.stagedFiles).toBe(1)
      expect(summary.totals.untrackedFiles).toBe(1)
      expect(summary.totals.insertions).toBe(1)
      expect(formatWorkspaceDiffSummary(summary)).toContain('2 files changed')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Home runtime and toolchain parity', () => {
  it('supports legacy CJK TextDecoder encodings, Bun.stdin helpers, and server.timeout', async () => {
    const chinese = new TextDecoder('gb18030', { fatal: true }).decode(Buffer.from('tdrSu9XC', 'base64'))
    expect(chinese).toBe('第一章')
    expect(typeof Bun.stdin.text).toBe('function')
    expect(typeof Bun.stdin.bytes).toBe('function')

    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        server.timeout(req, 10)
        return new Response('ok')
      },
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/`)
      expect(await res.text()).toBe('ok')
    }
    finally {
      await srv.stop(true)
    }
  })

  it('probes the local Home, home tsc, and Pantry toolchain cleanly', () => {
    const repoRoot = resolve(import.meta.dir, '../../..')
    const probe = probeRuntimeToolchain({ cwd: repoRoot })
    expect(probe.activeRuntime).toBeTruthy()
    expect(probe.pantryLockPresent).toBe(true)

    const help = spawnSync('sh', [join(repoRoot, 'scripts/install-home.sh'), '--help'], { encoding: 'utf8' })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('Usage: ./scripts/install-home.sh')
  })
})
