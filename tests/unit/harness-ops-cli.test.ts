import { describe, expect, test } from 'bun:test'
import commands from '../../app/Commands'

describe('Harness operational Buddy CLI commands', () => {
  test('registers forward, usage, service, and ops in app/Commands.ts', () => {
    expect(commands.forward).toBe('Forward')
    expect(commands.usage).toBe('Usage')
    expect(commands.service).toBe('Service')
    expect(commands.ops).toBe('Ops')
  })

  test('gives every command one definition', async () => {
    const names: string[] = []
    const chain: Record<string, () => unknown> = {}
    for (const method of ['option', 'action', 'alias', 'example', 'usage']) chain[method] = () => chain
    const cli = {
      on() {},
      command(name: string) {
        names.push(name.split(' ')[0]!)
        return chain
      },
    }
    for (const file of Object.values(commands)) {
      const register = (await import(`../../app/Commands/${file}`)).default as (cli: unknown) => void
      register(cli)
    }
    expect(names).toContain('harness:storage')
    expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([])
  })
})
