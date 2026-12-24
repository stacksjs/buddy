import { Buffer } from 'node:buffer'
import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'bun:test'
import { readLogArchive } from '../src/ci/log-archive'

/** A ZIP archive the way GitHub writes one. */
function zip(files: Record<string, string>): Buffer {
  const bodies: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0

  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(text)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034B50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(name.length, 26)

    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014B50, 0)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(Buffer.byteLength(text), 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)

    bodies.push(local, Buffer.from(name), data)
    directory.push(entry, Buffer.from(name))
    offset += 30 + name.length + data.length
  }

  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054B50, 0)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...bodies, ...directory, end])
}

describe('workflow run logs', () => {
  it('success case - reads the job that failed and leaves out the ones that passed', () => {
    const text = readLogArchive(zip({
      '0_lint.txt': 'all good\n',
      '1_test.txt': '(fail) adds\n##[error]Process completed with exit code 1.\n',
      'test/2_Run tests.txt': '(fail) adds\n##[error]Process completed with exit code 1.\n',
    }))

    expect(text).toBe('=== 1_test.txt ===\n(fail) adds\n##[error]Process completed with exit code 1.\n')
  })

  it('success case - drops colours and control characters', () => {
    expect(readLogArchive(zip({ 'a.txt': '\x1B[31mred\x1B[0m\r\nnext\tcell\0\x07\n' }))).toBe('=== a.txt ===\nred\nnext\tcell \n')
  })

  it('success case - keeps the end of a log that is too long, and all of a short one', () => {
    const text = readLogArchive(zip({
      'long.txt': `${'setup\n'.repeat(200_000)}##[error]long broke\n`,
      'short.txt': 'started\n##[error]short broke\n',
    }))!

    expect(text).toContain('##[error]long broke')
    expect(text).toContain('started\n##[error]short broke')
    expect(text.length).toBeLessThan(501_000)
  })

  it('success case - reads every log when none says it failed', () => {
    expect(readLogArchive(zip({ 'a.txt': 'one', 'b.txt': 'two' }))).toBe('=== a.txt ===\none\n=== b.txt ===\ntwo')
  })

  it('success case - plain text is left as it is', () => {
    expect(readLogArchive(Buffer.from('✓ passes\n'))).toBe('✓ passes\n')
  })

  it('failure case - a damaged or empty archive is not read as text', () => {
    const archive = zip({ 'a.txt': 'one' })

    expect(readLogArchive(archive.subarray(0, 40))).toBeNull()
    expect(readLogArchive(zip({}))).toBeNull()
  })
})
