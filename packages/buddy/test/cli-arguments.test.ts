import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import process from 'node:process'
import { CLI } from '@stacksjs/clapp'
import { commandFirst, run } from '../bin/arguments'
import { cli as buddy } from '../bin/cli'
import { WORKFLOW_PRESETS } from '../src/setup'

describe('arguments of the CLI', () => {
  let ran: unknown[][]
  let stderr: string
  let spies: Array<{ mockRestore: () => void }>

  beforeEach(() => {
    ran = []
    stderr = ''
    spies = [
      spyOn(process.stderr, 'write').mockImplementation((text) => {
        stderr += text
        return true
      }),
      spyOn(console, 'log').mockImplementation(() => {}),
    ]
  })

  afterEach(() => spies.forEach(spy => spy.mockRestore()))

  function cli(): CLI {
    const created = new CLI('buddy')
    const record = (...args: unknown[]): void => {
      ran.push(args.map(arg => arg && typeof arg === 'object' && !Array.isArray(arg) ? Object.fromEntries(Object.entries(arg).filter(([name]) => name.length > 1 && name !== '--')) : arg))
    }
    created.command('scan', 'Scan')
      .option('--verbose, -v', 'Say more')
      .option('--dry-run', 'Change nothing')
      .option('--ignore <names>', 'Names')
      .option('--days <number>', 'Days')
      .option('--retries <n>', 'Retries')
      .option('--strategy <major|minor|patch|all>', 'Strategy')
      .action(record)
    created.command('check <packages...>', 'Check').action(record)
    created.command('review [pr-number]', 'Review').action(record)
    created.command('fail', 'Fail').option('--verbose, -v', 'Say more').action(async () => {
      throw new Error('no such file')
    })
    created.option('--config <path>', 'Config')
    created.version('1.0.0')
    created.help()
    return created
  }

  it.each([
    [['--verbose', 'scan'], ['scan', '--verbose']],
    [['--config', 'scan', 'scan'], ['scan', '--config', 'scan']],
    [['--config=a.ts', 'check', 'react'], ['check', '--config=a.ts', 'react']],
    [['scan', '--verbose'], ['scan', '--verbose']],
    [['--', 'scan'], ['--', 'scan']],
  ])('success case - reads %j as %j', (typed, expected) => {
    expect(commandFirst(cli(), typed)).toEqual(expected)
  })

  it('success case - options before the command count', async () => {
    expect(await run(cli(), ['--verbose', '--config', 'a.ts', 'scan'])).toBe(0)
    expect(ran).toEqual([[{ verbose: true, config: 'a.ts' }]])
  })

  it('success case - several names stay a list of names', async () => {
    expect(await run(cli(), ['check', 'react', 'lodash'])).toBe(0)
    expect(ran).toEqual([[['react', 'lodash'], {}]])
  })

  it('success case - a repeated list adds up, and of anything else the last counts', async () => {
    expect(await run(cli(), ['scan', '--ignore', 'a,b', '--ignore', 'c', '--strategy', 'major', '--strategy', 'Patch'])).toBe(0)
    expect(ran).toEqual([[{ ignore: 'a,b,c', strategy: 'patch' }]])
  })

  it('success case - a switch can be spelled out', async () => {
    await run(cli(), ['scan', '--dry-run=false'])
    await run(cli(), ['scan', '--dry-run=true'])
    await run(cli(), ['scan', '--no-dry-run'])
    expect(ran).toEqual([[{ dryRun: false }], [{ dryRun: true }], [{ dryRun: false }]])
  })

  it('edge case - an input nobody filled in is one that was not given', async () => {
    expect(await run(cli(), ['scan', '--strategy', '', '--days='])).toBe(0)
    expect(ran).toEqual([[{}]])
  })

  it('success case - a pull request may be written with its #', async () => {
    await run(cli(), ['review', '#17'])
    await run(cli(), ['review'])
    expect(ran).toEqual([['17', {}], [undefined, {}]])
  })

  it.each([
    [['scan', '--strategy', 'minr'], '--strategy "minr" is not one of: major, minor, patch, all'],
    [['scan', '--days', '7d'], '--days "7d" is not a whole number of 1 or more'],
    [['scan', '--days', '0'], 'whole number of 1 or more'],
    [['scan', '--retries=-1'], 'whole number of 0 or more'],
    [['scan', '--dry-run=maybe'], '--dry-run is a switch and takes no value, got "maybe"'],
    [['scan', 'react'], 'Unexpected argument: react'],
    [['review', '12abc'], '<pr-number> "12abc" is not a whole number'],
    [['scan', '--frobnicate'], 'Unknown option `--frobnicate`'],
    [['check'], 'Missing required argument'],
    [['--frobnicate'], 'No command in "--frobnicate"'],
  ])('failure case - %j is a mistake, and says which', async (typed, message) => {
    expect(await run(cli(), typed)).toBe(1)
    expect(stderr).toContain(message)
    expect(stderr).not.toContain('    at ')
    expect(ran).toEqual([])
  })

  it('failure case - what went wrong is one line, unless --verbose asks where', async () => {
    expect(await run(cli(), ['fail'])).toBe(1)
    expect(stderr).toBe('❌ no such file\n')
    await run(cli(), ['fail', '-v'])
    expect(stderr).toContain('cli-arguments.test.ts')
  })

  it.each([[[]], [['--verbose']], [['scan', 'too', 'many', '--help']], [['--help']]])('success case - %j shows help', async (typed) => {
    const parser = cli()
    const help = spyOn(parser, 'outputHelp').mockImplementation(() => {})
    await run(parser, typed)
    expect(help).toHaveBeenCalledTimes(1)
    expect(ran).toEqual([])
  })

  it('success case - the presets setup offers are the ones there are', () => {
    const option = buddy.commands.find(command => command.name === 'setup')!.options.find(option => option.name === 'preset')!
    expect(option.rawName.match(/<(.+)>/)![1]!.split('|').sort()).toEqual([...WORKFLOW_PRESETS].sort())
  })

  it('success case - what the configuration says about pinning and latest is not overridden', async () => {
    for (const name of ['dashboard', 'scan', 'update']) {
      await buddy.parse(['bun', 'buddy', name], { run: false })
      expect(buddy.options.pin).toBeUndefined()
      expect(buddy.options.respectLatest).toBeUndefined()
    }
    await buddy.parse(['bun', 'buddy', 'dashboard', '--no-pin'], { run: false })
    expect(buddy.options.pin).toBe(false)
  })
})
