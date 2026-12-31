import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { RELEASE_KEYS } from '../../../scripts/release-keys'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

const names = [...RELEASE_KEYS, 'APP_NAME_FOR_TEST']
const before = Object.fromEntries(names.map(name => [name, process.env[name]]))

afterEach(() => {
  for (const name of names) {
    if (before[name] === undefined) delete process.env[name]
    else process.env[name] = before[name]
  }
})

it('starts agents, terminals and scripts without the keys that sign a release', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-environment-'))
  const databasePath = join(dir, 'test.sqlite')
  prepareDatabase(databasePath)
  for (const name of names) process.env[name] = 'from .env'
  const host = await serve({ port: 0, databasePath })
  try {
    const child = Bun.spawnSync(['/usr/bin/env'], { env: process.env })
    const seen = child.stdout.toString().split('\n').map(line => line.split('=')[0]!)
    expect(names.filter(name => seen.includes(name))).toEqual(['APP_NAME_FOR_TEST'])
  }
  finally {
    await host.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('gives every child it starts with Bun.spawn an environment, so none falls back to the original one', async () => {
  for (const folder of [join(import.meta.dir, '../src'), join(import.meta.dir, '../../drivers/src')]) {
    for await (const file of new Bun.Glob('**/*.ts').scan(folder)) {
      const source = await Bun.file(join(folder, file)).text()
      for (const { index } of source.matchAll(/Bun\.spawn(?:Sync)?\(/g)) {
        let end = source.indexOf('(', index) + 1
        for (let depth = 1; depth; end++) depth += '([{'.includes(source[end]!) ? 1 : ')]}'.includes(source[end]!) ? -1 : 0
        expect(source.slice(index, end), `${file} starts a child without env`).toMatch(/\benv\b/)
      }
    }
  }
})
