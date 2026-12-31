import { Glob } from 'bun'
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { expect, test } from 'bun:test'

const resources = resolve(import.meta.dir, '../../../resources')

/** A missing partial renders its error into the page instead of failing the request. */
test('every relative include in the views exists', async () => {
  const missing: string[] = []
  for await (const path of new Glob('**/*.stx').scan({ cwd: resources, absolute: true })) {
    const source = await Bun.file(path).text()
    for (const [, target] of source.matchAll(/@include(?:When|Unless|If|First)?\([^'"\n]*['"](\.{1,2}\/[^'"]+)['"]/gu)) {
      const file = join(dirname(path), target!)
      if (!existsSync(file) && !existsSync(`${file}.stx`)) missing.push(`${relative(resources, path)}: ${target}`)
    }
  }
  expect(missing).toEqual([])
})
