import { describe, expect, test } from 'bun:test'
import commands from '../../app/Commands'
import registerOps from '../../app/Commands/Ops'

describe('Harness operational Buddy CLI commands', () => {
  test('registers forward, usage, service, and ops in app/Commands.ts', () => {
    expect(commands.forward).toBe('Forward')
    expect(commands.usage).toBe('Usage')
    expect(commands.service).toBe('Service')
    expect(commands.ops).toBe('Ops')
  })

  test('registers harness:health, harness:storage, and harness:triage subcommands', () => {
    const names: string[] = []
    const fakeCli = {
      command(name: string) {
        names.push(name)
        const chain = {
          option() { return chain },
          action() { return chain },
        }
        return chain
      },
    }
    registerOps(fakeCli as never)
    expect(names).toEqual(['harness:health', 'harness:storage', 'harness:triage'])
  })
})
