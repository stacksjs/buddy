import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fetchZigHash } from '../src/utils/zig-registry'

/** Parses arguments the way Zig's own `cmdFetch` does. */
const ZIG = `#!/bin/sh
shift
for arg in "$@"; do
  case "$arg" in -*) echo "error: unrecognized parameter: '$arg'" >&2; exit 1 ;; esac
done
echo "httpz-0.6.0-PNVzrBtMBwDvBzBOAFrVMnhIZDg"
`

describe('fetchZigHash', () => {
  const previousPath = process.env.PATH
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'buddy-zig-'))
    writeFileSync(join(dir, 'zig'), ZIG)
    chmodSync(join(dir, 'zig'), 0o755)
    process.env.PATH = `${dir}:${previousPath}`
  })

  afterEach(() => {
    process.env.PATH = previousPath
    rmSync(dir, { recursive: true, force: true })
  })

  it('success case - passes nothing Zig takes for an unknown option', async () => {
    expect(await fetchZigHash('https://example.test/httpz-0.6.0.tar.gz')).toBe('httpz-0.6.0-PNVzrBtMBwDvBzBOAFrVMnhIZDg')
  })

  it('failure case - refuses a URL that would be read as an option', async () => {
    expect(await fetchZigHash('--global-cache-dir=/tmp')).toBeNull()
  })
})
