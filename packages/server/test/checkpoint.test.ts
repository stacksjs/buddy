import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capture, checkpointRetentionDays, pruneCheckpoints, restore, restoreRepositories, snapshotTree } from '../src/checkpoint'

/**
 * Reverting destroys work by design, so these tests are mostly about what a
 * checkpoint must *not* do: touch the user's index, their branch, their stash,
 * or anything gitignored — and never leave the workspace in a state that never
 * existed.
 */

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-ckpt-'))
  const run = (...args: string[]) => spawnSync('git', args, { cwd: dir })
  run('init', '-q')
  run('config', 'user.email', 'test@example.com')
  run('config', 'user.name', 'Test')
  writeFileSync(join(dir, '.gitignore'), 'ignored/\n')
  writeFileSync(join(dir, 'tracked.txt'), 'original\n')
  run('add', '.')
  run('commit', '-qm', 'first')
  return dir
}

const g = (dir: string, ...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).stdout?.trim() ?? ''
const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8')

describe('capturing a checkpoint', () => {
  it('captures an unsigned checkpoint with its own identity', async () => {
    const dir = repo()
    try {
      g(dir, 'config', 'commit.gpgSign', 'true')
      g(dir, 'config', 'gpg.program', '/nonexistent-gpg-program')
      const result = await capture(dir)
      expect(result.ref).toMatch(/^[0-9a-f]{40}$/)
      expect(g(dir, 'show', '-s', '--format=%an <%ae>%n%cn <%ce>', result.ref!))
        .toBe('Harness <checkpoint@harness.invalid>\nHarness <checkpoint@harness.invalid>')
      expect(g(dir, 'cat-file', 'commit', result.ref!)).not.toContain('\ngpgsig ')
      expect(g(dir, 'config', 'user.name')).toBe('Test')
      expect(g(dir, 'config', 'commit.gpgSign')).toBe('true')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('captures modifications and untracked files together', async () => {
    // An agent's *new* file is the common case, and a snapshot that missed it
    // would leave that file behind on every revert.
    const dir = repo()
    try {
      writeFileSync(join(dir, 'tracked.txt'), 'changed\n')
      writeFileSync(join(dir, 'created.txt'), 'new\n')
      const { ref } = await capture(dir)

      const listed = g(dir, 'ls-tree', '-r', '--name-only', ref!)
      expect(listed).toContain('tracked.txt')
      expect(listed).toContain('created.txt')
      expect(g(dir, 'show', `${ref}:tracked.txt`)).toBe('changed')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('leaves the working tree, index, branch and stash exactly as they were', async () => {
    // The whole reason for a temporary index instead of `git stash`.
    const dir = repo()
    try {
      writeFileSync(join(dir, 'tracked.txt'), 'changed\n')
      writeFileSync(join(dir, 'staged.txt'), 'staged\n')
      spawnSync('git', ['add', 'staged.txt'], { cwd: dir })

      const headBefore = g(dir, 'rev-parse', 'HEAD')
      const statusBefore = g(dir, 'status', '--porcelain')
      const stashBefore = g(dir, 'stash', 'list')

      await capture(dir)

      expect(g(dir, 'rev-parse', 'HEAD')).toBe(headBefore)
      expect(g(dir, 'status', '--porcelain')).toBe(statusBefore)
      expect(g(dir, 'stash', 'list')).toBe(stashBefore)
      expect(read(dir, 'tracked.txt')).toBe('changed\n')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('excludes ignored files', async () => {
    const dir = repo()
    try {
      mkdirSync(join(dir, 'ignored'))
      writeFileSync(join(dir, 'ignored', 'huge.bin'), 'x')
      const { ref } = await capture(dir)

      expect(g(dir, 'ls-tree', '-r', '--name-only', ref!)).not.toContain('ignored/')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('declines a plain directory without failing', async () => {
    // A workspace need not be a repository, and a turn must not fail because
    // its workspace is not under version control.
    const dir = mkdtempSync(join(tmpdir(), 'harness-plain-'))
    try {
      expect(await capture(dir)).toEqual({ ref: null, reason: 'not-a-repository' })
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('declines a repository with no commits', async () => {
    // `commit-tree -p HEAD` has no parent to point at.
    const dir = mkdtempSync(join(tmpdir(), 'harness-empty-'))
    try {
      spawnSync('git', ['init', '-q'], { cwd: dir })
      expect((await capture(dir)).reason).toBe('no-commits')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('files too large for a checkpoint', () => {
  const small = { maxFileBytes: 1024 }
  const big = (fill: string) => fill.repeat(4096)

  it('leaves them alone on undo, tracked or not', async () => {
    const dir = repo()
    try {
      mkdirSync(join(dir, 'data'))
      writeFileSync(join(dir, 'tracked.txt'), big('mine'))
      writeFileSync(join(dir, 'data', 'odd "name"\n.bin'), big('new'))
      const { ref, leftOut } = await capture(dir, 'x', [], small)
      expect(leftOut).toEqual(['tracked.txt', 'data/odd "name"\n.bin'])
      writeFileSync(join(dir, 'agent.txt'), 'made later')

      const result = await restore(dir, ref!)

      expect(result).toMatchObject({ ok: true, removed: 1, leftOut })
      expect(read(dir, 'tracked.txt')).toBe(big('mine'))
      expect(read(dir, 'data/odd "name"\n.bin')).toBe(big('new'))
      expect(existsSync(join(dir, 'agent.txt'))).toBe(false)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('still undoes a large file the agent created or changed after the checkpoint', async () => {
    const dir = repo()
    try {
      const { ref } = await capture(dir, 'x', [], small)
      writeFileSync(join(dir, 'tracked.txt'), big('agent'))
      writeFileSync(join(dir, 'created.bin'), big('agent'))
      expect(await restore(dir, ref!)).toMatchObject({ ok: true, removed: 1 })
      expect(read(dir, 'tracked.txt')).toBe('original\n')
      expect(existsSync(join(dir, 'created.bin'))).toBe(false)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('keeps them through a coordinated rewind and puts everything back when one fails', async () => {
    const dir = repo()
    try {
      const large = 'x'.repeat(11 * 1024 * 1024)
      writeFileSync(join(dir, 'mine.bin'), large)
      const { ref } = await capture(dir)
      writeFileSync(join(dir, 'tracked.txt'), large)
      const target = { path: dir, label: 'Project root', ref: ref!, excluded: [] }

      let checks = 0
      const failed = await restoreRepositories([target], 'fail', () => ++checks < 2)
      expect(failed.ok).toBe(false)
      expect(read(dir, 'tracked.txt') === large).toBe(true)

      const result = await restoreRepositories([target], 'pass', () => true, async () => true)
      expect(result).toMatchObject({ ok: true, leftOut: ['mine.bin'] })
      expect(read(dir, 'tracked.txt')).toBe('original\n')
      expect(read(dir, 'mine.bin') === large).toBe(true)
      await result.cleanup?.()
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  }, 60_000)
})

describe('reusing the live index', () => {
  it('sees edits that keep the size and time Git recorded', async () => {
    const dir = repo()
    try {
      // Same length, same second as the index write: only a content check can tell.
      writeFileSync(join(dir, 'tracked.txt'), 'ORIGINAL\n')
      const tree = await snapshotTree(dir)
      expect(g(dir, 'show', `${tree}:tracked.txt`)).toBe('ORIGINAL')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('ignores flags that tell Git not to look at the disk', async () => {
    const dir = repo()
    try {
      g(dir, 'update-index', '--assume-unchanged', 'tracked.txt')
      writeFileSync(join(dir, 'tracked.txt'), 'edited behind the flag\n')
      expect(g(dir, 'show', `${await snapshotTree(dir)}:tracked.txt`)).toBe('edited behind the flag')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('matches a snapshot built from the last commit', async () => {
    const dir = repo()
    try {
      writeFileSync(join(dir, 'staged.txt'), 'staged')
      g(dir, 'add', 'staged.txt')
      writeFileSync(join(dir, 'staged.txt'), 'then edited')
      rmSync(join(dir, 'tracked.txt'))
      const index = readFileSync(join(dir, '.git/index'))
      expect(await snapshotTree(dir)).toBe(await snapshotTree(dir, [], 'HEAD'))
      expect(readFileSync(join(dir, '.git/index')).equals(index)).toBe(true)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('keeping undo points', () => {
  it('survives garbage collection until the retention limit', async () => {
    const dir = repo()
    try {
      const loose = (await capture(dir, 'loose')).ref!
      writeFileSync(join(dir, 'tracked.txt'), 'kept\n')
      const kept = (await capture(dir, 'kept', [], { retain: true })).ref!
      g(dir, 'gc', '--prune=now', '--quiet')
      expect(g(dir, 'cat-file', '-t', loose)).toBe('')
      expect(g(dir, 'cat-file', '-t', kept)).toBe('commit')

      expect(await pruneCheckpoints(dir)).toBe(0)
      expect(await pruneCheckpoints(dir, Date.now() + (checkpointRetentionDays + 1) * 86_400_000)).toBe(1)
      expect(g(dir, 'for-each-ref', 'refs/harness/checkpoints')).toBe('')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('restoring a checkpoint', () => {
  it('puts a modified file back', async () => {
    const dir = repo()
    try {
      const { ref } = await capture(dir)
      writeFileSync(join(dir, 'tracked.txt'), 'agent wrote this\n')

      const result = await restore(dir, ref!)

      expect(result.ok).toBe(true)
      expect(read(dir, 'tracked.txt')).toBe('original\n')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('removes a file the agent created after the checkpoint', async () => {
    // The half that is easy to forget. Restoring only what the checkpoint had
    // leaves the new file behind, producing a state that never existed.
    const dir = repo()
    try {
      const { ref } = await capture(dir)
      writeFileSync(join(dir, 'agent-made-this.ts'), 'export const x = 1\n')

      const result = await restore(dir, ref!)

      expect(existsSync(join(dir, 'agent-made-this.ts'))).toBe(false)
      expect(result.removed).toBe(1)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('brings back a file the agent deleted', async () => {
    const dir = repo()
    try {
      const { ref } = await capture(dir)
      rmSync(join(dir, 'tracked.txt'))

      await restore(dir, ref!)

      expect(read(dir, 'tracked.txt')).toBe('original\n')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('never touches ignored files', async () => {
    // node_modules is not in a checkpoint and must not be deleted by one.
    const dir = repo()
    try {
      mkdirSync(join(dir, 'ignored'))
      writeFileSync(join(dir, 'ignored', 'keep.bin'), 'precious')
      const { ref } = await capture(dir)
      writeFileSync(join(dir, 'ignored', 'also-keep.bin'), 'also precious')

      await restore(dir, ref!)

      expect(existsSync(join(dir, 'ignored', 'keep.bin'))).toBe(true)
      expect(existsSync(join(dir, 'ignored', 'also-keep.bin'))).toBe(true)
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('leaves HEAD and the index alone', async () => {
    // A revert is about the working tree. Moving the branch or leaving staged
    // deletions behind would make the next commit wrong in a way nobody looks
    // for.
    const dir = repo()
    try {
      const { ref } = await capture(dir)
      const headBefore = g(dir, 'rev-parse', 'HEAD')
      writeFileSync(join(dir, 'tracked.txt'), 'user staged this\n')
      g(dir, 'add', 'tracked.txt')
      const indexBefore = readFileSync(join(dir, '.git', 'index'))
      writeFileSync(join(dir, 'extra.txt'), 'x\n')

      expect((await restore(dir, ref!)).ok).toBe(true)

      expect(read(dir, 'tracked.txt')).toBe('original\n')
      expect(g(dir, 'rev-parse', 'HEAD')).toBe(headBefore)
      expect(readFileSync(join(dir, '.git', 'index'))).toEqual(indexBefore)
      expect(g(dir, 'show', ':tracked.txt')).toBe('user staged this')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('keeps the whole checkout when a staged removal path would traverse a symlink', async () => {
    const dir = repo()
    const other = mkdtempSync(join(tmpdir(), 'harness-ckpt-sibling-'))
    try {
      const { ref } = await capture(dir)
      mkdirSync(join(dir, 'added'))
      writeFileSync(join(dir, 'added', 'file.txt'), 'new staged file')
      g(dir, 'add', 'added/file.txt')
      rmSync(join(dir, 'added'), { recursive: true })
      writeFileSync(join(other, 'file.txt'), 'unrelated file')
      symlinkSync(other, join(dir, 'added'), 'dir')
      writeFileSync(join(dir, 'tracked.txt'), 'new working copy')
      const indexBefore = readFileSync(join(dir, '.git', 'index'))

      expect(await restore(dir, ref!)).toMatchObject({ ok: false, restored: 0, removed: 0 })
      expect(read(dir, 'tracked.txt')).toBe('new working copy')
      expect(read(other, 'file.txt')).toBe('unrelated file')
      expect(readFileSync(join(dir, '.git', 'index'))).toEqual(indexBefore)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(other, { recursive: true, force: true })
    }
  })

  it('refuses an unknown ref rather than half-restoring', async () => {
    const dir = repo()
    try {
      const result = await restore(dir, '0000000000000000000000000000000000000000')
      expect(result.ok).toBe(false)
      expect(result.reason).toContain('unknown checkpoint')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('round-trips a whole tangle of changes', async () => {
    const dir = repo()
    try {
      mkdirSync(join(dir, 'src'))
      writeFileSync(join(dir, 'src', 'a.ts'), 'a\n')
      writeFileSync(join(dir, 'src', 'b.ts'), 'b\n')
      spawnSync('git', ['add', '.'], { cwd: dir })
      spawnSync('git', ['commit', '-qm', 'second'], { cwd: dir })

      const { ref } = await capture(dir)

      // Everything an agent might do at once.
      writeFileSync(join(dir, 'src', 'a.ts'), 'a modified\n')
      rmSync(join(dir, 'src', 'b.ts'))
      writeFileSync(join(dir, 'src', 'c.ts'), 'c\n')
      writeFileSync(join(dir, 'tracked.txt'), 'clobbered\n')

      await restore(dir, ref!)

      expect(read(dir, 'src/a.ts')).toBe('a\n')
      expect(read(dir, 'src/b.ts')).toBe('b\n')
      expect(existsSync(join(dir, 'src', 'c.ts'))).toBe(false)
      expect(read(dir, 'tracked.txt')).toBe('original\n')
      // And the workspace is genuinely clean against the checkpoint.
      expect(g(dir, 'status', '--porcelain')).toBe('')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('resets staging in scope and preserves a nested path with Git pathspec characters', async () => {
    const dir = repo()
    try {
      const excluded = 'nested[scope]'
      mkdirSync(join(dir, excluded))
      writeFileSync(join(dir, excluded, 'held.txt'), 'baseline')
      g(dir, '--literal-pathspecs', 'add', `${excluded}/held.txt`)
      g(dir, 'commit', '-qm', 'nested baseline')
      const { ref } = await capture(dir, 'baseline', [excluded])
      writeFileSync(join(dir, 'tracked.txt'), 'staged in scope')
      writeFileSync(join(dir, excluded, 'held.txt'), 'staging outside scope')
      g(dir, '--literal-pathspecs', 'add', 'tracked.txt', `${excluded}/held.txt`)
      writeFileSync(join(dir, excluded, 'held.txt'), 'current working file outside scope')

      const result = await restoreRepositories([{ path: dir, label: 'Root', ref: ref!, excluded: [excluded] }], 'nested-stage-fixture', () => true)
      expect(result.ok).toBe(true)
      await result.cleanup?.()
      expect(read(dir, 'tracked.txt')).toBe('original\n')
      expect(g(dir, 'show', ':tracked.txt')).toBe('original')
      expect(read(dir, `${excluded}/held.txt`)).toBe('current working file outside scope')
      expect(g(dir, 'show', `:${excluded}/held.txt`)).toBe('staging outside scope')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('is idempotent', async () => {
    // A double-click, or a retried command, must not do something different the
    // second time.
    const dir = repo()
    try {
      const { ref } = await capture(dir)
      writeFileSync(join(dir, 'tracked.txt'), 'changed\n')

      await restore(dir, ref!)
      const once = g(dir, 'status', '--porcelain')
      const second = await restore(dir, ref!)

      expect(second.ok).toBe(true)
      expect(g(dir, 'status', '--porcelain')).toBe(once)
      expect(read(dir, 'tracked.txt')).toBe('original\n')
    }
    finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
