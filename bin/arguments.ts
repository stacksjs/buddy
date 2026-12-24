import type { CLI } from '@stacksjs/clapp'
import process from 'node:process'
import { formatError } from '../src/utils/errors'

type Command = CLI['commands'][number]
type Option = Command['options'][number]

/** Something was typed that no command can act on. */
export class UsageError extends Error {}

/** What a value has to be, read from how the option or argument is declared. */
const WHOLE_NUMBERS: Record<string, { min: number }> = {
  'number': { min: 1 },
  'count': { min: 1 },
  'n': { min: 0 },
  'pr-number': { min: 1 },
}

/** Declarations whose value is a comma-separated list. */
const LISTS = new Set(['names', 'ids', 'sources'])

/** The `number` in `--days <number>`. */
function placeholder(option: Option): string | undefined {
  return option.rawName.match(/[<[]([^\]>]+)[\]>]/)?.[1]
}

function flag(option: Option): string {
  return `--${option.name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`
}

/** Check one value against what its declaration says. */
function checkValue(name: string, kind: string, value: string): string {
  if (kind.includes('|')) {
    const choices = kind.split('|')
    const choice = value.toLowerCase()
    if (!choices.includes(choice))
      throw new UsageError(`${name} "${value}" is not one of: ${choices.join(', ')}`)
    return choice
  }

  const range = WHOLE_NUMBERS[kind]
  if (!range)
    return value
  // `#17` is how a pull request is written everywhere else.
  const digits = kind === 'pr-number' ? value.replace(/^#/, '') : value
  if (!/^\d+$/.test(digits) || !Number.isSafeInteger(Number(digits)) || Number(digits) < range.min)
    throw new UsageError(`${name} "${value}" is not a whole number of ${range.min} or more`)
  return digits
}

/**
 * Put options that were typed before the command behind it.
 *
 * The parser only looks for a command in the first argument, so that
 * `buddy --verbose scan` ran nothing and said nothing.
 */
export function commandFirst(cli: CLI, args: string[]): string[] {
  const takesValue = new Set([cli.globalCommand, ...cli.commands].flatMap(command => command.options)
    .filter(option => !option.isBoolean)
    .flatMap(option => option.rawName.replace(/[<[].*/, '').split(',').map(name => name.trim())))

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--')
      break
    if (args[i]!.startsWith('-')) {
      // `--config=file` carries its value along.
      if (takesValue.has(args[i]!))
        i++
      continue
    }
    return [args[i]!, ...args.slice(0, i), ...args.slice(i + 1)]
  }
  return args
}

/** Bring the parsed options into the shape their declarations promise. */
function checkOptions(cli: CLI, command: Command): void {
  for (const option of [...cli.globalCommand.options, ...command.options]) {
    const given = cli.options[option.name]
    const set = (value: unknown): void => {
      for (const name of option.names) {
        if (value === undefined)
          delete cli.options[name]
        else
          cli.options[name] = value
      }
    }

    if (given === undefined)
      continue

    if (option.isBoolean) {
      // A flag that is repeated says the same thing, or the last one wins.
      const last = Array.isArray(given) ? given.at(-1) : given
      if (last !== true && last !== false && last !== 'true' && last !== 'false')
        throw new UsageError(`${flag(option)} is a switch and takes no value, got "${last}"`)
      set(last === true || last === 'true')
      continue
    }

    const kind = placeholder(option) ?? ''
    const values = [given].flat().map(String)
    const value = LISTS.has(kind) ? values.join(',') : values.at(-1)!
    // What a workflow passes for an input nobody filled in.
    set(value.trim() === '' ? undefined : checkValue(flag(option), kind, value))
  }
}

/** Check the arguments that are not options, and how many there are. */
function checkArguments(cli: CLI, command: Command): void {
  const declared = command.args
  const extra = declared.at(-1)?.variadic ? [] : cli.args.slice(declared.length)
  if (extra.length > 0)
    throw new UsageError(`Unexpected argument${extra.length > 1 ? 's' : ''}: ${extra.join(' ')}. Quote a value that has spaces in it`)
  cli.args = cli.args.map((value, index) => checkValue(`<${declared[Math.min(index, declared.length - 1)]!.value}>`, declared[index]?.value ?? '', String(value)))
}

/**
 * Parse what was typed and run the command it names.
 *
 * @param cli - The registered commands
 * @param args - What follows `buddy`
 * @returns The exit code, when the command did not end the process itself
 */
export async function run(cli: CLI, args: string[]): Promise<number> {
  const words = args.includes('--') ? args.slice(0, args.indexOf('--')) : args
  let ordered = commandFirst(cli, args)
  // Help is about the command, whatever else was typed.
  if (words.some(word => word === '--help' || word === '-h'))
    ordered = ordered[0]?.startsWith('-') ? ['--help'] : [ordered[0]!, '--help']

  try {
    await cli.parse(['bun', cli.name, ...ordered], { run: false })
    const command = cli.matchedCommand
    if (!command) {
      if (ordered.some(word => ['--help', '-h', '--version', '-v'].includes(word)))
        return 0
      cli.outputHelp()
      if (ordered.length === 0)
        return 0
      throw new UsageError(`No command in "${args.join(' ')}"`)
    }

    command.checkUnknownOptions()
    command.checkOptionValue()
    command.checkRequiredArgs()
    checkOptions(cli, command)
    checkArguments(cli, command)
  }
  catch (error) {
    process.stderr.write(`❌ ${formatError(error)}\n`)
    return 1
  }

  try {
    await cli.runMatchedCommand()
    return 0
  }
  catch (error) {
    // Where it happened is for whoever debugs Buddy, and asks for it.
    const details = cli.options.verbose === true && error instanceof Error && error.stack ? `\n${error.stack}` : ''
    process.stderr.write(`❌ ${formatError(error)}${details}\n`)
    return 1
  }
}
