import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { joinPaths, loginShellPath } from '../../app/Desktop/shell-path'

const folder = mkdtempSync(join(tmpdir(), 'harness-shell-'))
function shell(name: string, body: string): string {
  const path = join(folder, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}
afterEach(() => { for (const name of ['chatty', 'hangs']) rmSync(join(folder, name), { force: true }) })

test('reads the PATH a login shell sets, past whatever its profile prints', async () => {
  const path = shell('chatty', 'echo "Welcome back"; PATH="/opt/agents:/usr/bin"; export PATH; [ "$1" = -ilc ] && eval "$2"; echo bye')
  expect(await loginShellPath(path)).toBe('/opt/agents:/usr/bin')
})

test('starts without that PATH when the shell hangs, is missing, or is not set', async () => {
  expect(await loginShellPath(shell('hangs', 'exec sleep 30'), 100)).toBe('')
  expect(await loginShellPath(join(folder, 'none'))).toBe('')
  expect(await loginShellPath('')).toBe('')
})

test('joins PATH values in order without repeating a folder', () => {
  expect(joinPaths('/a:/b', undefined, '/b::/c')).toBe('/a:/b:/c')
})
