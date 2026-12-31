import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeBinary, runQuiet } from '../src/cli-driver'

it.skipIf(process.platform === 'win32')('collects CLI output after the launcher exits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-cli-probe-'))
  const binary = join(dir, 'provider')
  try {
    // A wrapper can exit while its worker still owns the stdout pipe.
    writeFileSync(binary, "#!/bin/sh\n(sleep 0.2; printf 'provider 1.2.3\\n') &\nexit 0\n", { mode: 0o755 })
    expect(await runQuiet(binary, [])).toEqual({ ok: true, output: 'provider 1.2.3\n' })
    expect(await probeBinary(binary)).toEqual({ status: 'ready', version: 'provider 1.2.3', binaryPath: binary })
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('names the CLI in its messages, not the path it was resolved from', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-cli-label-'))
  try {
    // A named account's executable is an absolute path, and these messages
    // reach the client through the provider catalog, which carries none.
    const missing = await probeBinary(join(dir, 'provider'))
    expect(missing).toEqual({ status: 'unavailable', message: 'provider is not installed' })
    expect(JSON.stringify(missing)).not.toInclude(dir)

    const failing = join(dir, 'exits-two')
    writeFileSync(failing, '#!/bin/sh\nexit 2\n', { mode: 0o755 })
    expect(await probeBinary(failing)).toEqual({ status: 'failed', message: 'exits-two --version exited 2' })

    // An explicit label wins, for a driver whose CLI is not named after its file.
    expect(await probeBinary(join(dir, 'provider'), undefined, process.env, 'opencode'))
      .toEqual({ status: 'unavailable', message: 'opencode is not installed' })
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
