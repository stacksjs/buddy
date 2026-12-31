import type { ProviderCommand } from './types'

const LONGEST_DESCRIPTION = 240

/**
 * An agent's commands as the composer offers them. Names come from files in the
 * project and home folders, so anything that could not be typed back as one
 * word is left out.
 */
export function providerCommands(prefix: ProviderCommand['prefix'], entries: unknown): ProviderCommand[] {
  if (!Array.isArray(entries)) return []
  const commands = new Map<string, ProviderCommand>()
  for (const entry of entries) {
    const name = typeof entry?.name === 'string' ? entry.name.replace(/^[/$]/u, '') : ''
    if (!/^[^\s/$][^\s]{0,99}$/u.test(name) || commands.has(name)) continue
    const text = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
    const description = text(entry.description)
    const argumentHint = text(entry.argumentHint)
    commands.set(name, {
      prefix, name,
      ...(description ? { description: description.length > LONGEST_DESCRIPTION ? description.slice(0, LONGEST_DESCRIPTION - 3).trimEnd() + '...' : description } : {}),
      ...(argumentHint ? { argumentHint } : {}),
    })
  }
  return [...commands.values()]
}
