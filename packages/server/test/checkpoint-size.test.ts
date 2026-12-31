import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capture, findOversizedCheckpointFiles } from '../src/checkpoint'

describe('checkpoint size guard', () => {
  test('skips oversized changing files during checkpoint capture (#50132)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-ckpt-size-'))
    try {
      execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@harness.invalid'], { cwd: dir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
      writeFileSync(join(dir, 'small.txt'), 'hello\n')
      execFileSync('git', ['add', 'small.txt'], { cwd: dir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })

      writeFileSync(join(dir, 'small.txt'), 'updated\n')
      writeFileSync(join(dir, 'huge.bin'), Buffer.alloc(4096, 1))

      const oversized = await findOversizedCheckpointFiles(dir, 1024)
      expect(oversized).toEqual(['huge.bin'])

      const result = await capture(dir, 'test checkpoint', [], { maxFileBytes: 1024 })
      expect(result.ref).toBeTruthy()
      expect(result.leftOut).toEqual(['huge.bin'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
