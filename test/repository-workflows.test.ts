import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const files = [...new Bun.Glob('.github/workflows/*.{yml,yaml}').scanSync({ cwd: ROOT, dot: true })].sort()

interface Workflow {
  jobs: Record<string, { needs?: string | string[] } & Record<string, unknown>>
}

/**
 * GitHub rejects a whole workflow over one job that does not exist, and all it
 * shows for it is a failed run without a log.
 */
describe('the workflows of this repository', () => {
  it('success case - are found', () => {
    expect(files).toContain('.github/workflows/buddy.yml')
  })

  it.each(files)('success case - %s only names jobs it has', async (file) => {
    const { jobs } = Bun.YAML.parse(await Bun.file(join(ROOT, file)).text()) as Workflow

    for (const [name, job] of Object.entries(jobs)) {
      const needs = [job.needs ?? []].flat()
      const read = [...JSON.stringify(job).matchAll(/\bneeds\.([\w-]+)\./g)].map(match => match[1]!)
      expect({ name, unknown: needs.filter(needed => !(needed in jobs)) }).toEqual({ name, unknown: [] })
      expect({ name, undeclared: read.filter(needed => !needs.includes(needed)) }).toEqual({ name, undeclared: [] })
    }
  })
})
