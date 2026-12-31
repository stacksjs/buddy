import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareFirstPage } from '../../../app/Support/desktop-window'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

it('has the first page ready before the window asks, also where it must sign in', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'first-page-'))
  const databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
  const start = (remote: boolean) => serve({ port: 0, databasePath, remote, localTokenPath: join(dir, 'token') })
  const local = await start(false)
  try {
    const address = `http://127.0.0.1:${local.server.port}/`
    expect(await prepareFirstPage(address)).toBe(true)
    expect((await fetch(address)).headers.get('x-render-cache')).toBe('hit')
  }
  finally { await local.stop() }

  const remote = await start(true)
  const address = `http://127.0.0.1:${remote.server.port}/`
  try {
    expect(await prepareFirstPage(address, 'not-the-token')).toBe(false)
    expect(await prepareFirstPage(address, remote.access!.localToken)).toBe(true)
  }
  finally { await remote.stop() }
  // A host that has gone is the window's to report.
  expect(await prepareFirstPage(address)).toBe(false)
  rmSync(dir, { recursive: true, force: true })
})
