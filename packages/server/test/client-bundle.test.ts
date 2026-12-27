import { expect, it } from 'bun:test'
import { join } from 'node:path'
import { codecEntry } from '../src/client-bundle'

// The workspace view imports these at runtime, where a missing name is only
// `undefined` until the moment someone needs it.
it('exports every name the workspace view imports', async () => {
  const exported = new Set(new Bun.Transpiler({ loader: 'ts' }).scan(codecEntry).exports)
  const view = await Bun.file(join(import.meta.dir, '../../../resources/views/harness.stx')).text()
  const used = new Set<string>()
  for (const [, names] of view.matchAll(/const \{([^}]+)\} = (?:codec\b|await import\(codecUrl\))/gu))
    for (const name of names!.split(',')) used.add(name.split(':')[0]!.trim())
  for (const [, name] of view.matchAll(/\bcodec\.(\w+)/gu)) used.add(name!)

  expect(used.size).toBeGreaterThan(20)
  expect([...used].filter(name => name && !exported.has(name))).toEqual([])
})
