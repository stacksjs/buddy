import type { Command } from '@harness/contract'
import { agentToolsAddress } from './agent-tools-address'

/** One of a profile's MCP servers as Settings lists it. Values are never sent, only the names that hold them. */
export interface McpServerRow {
  name: string
  transport: 'stdio' | 'sse' | 'http'
  /** Harness hosts this server itself. */
  builtIn?: true
  enabled: boolean
  /** The command line or address. */
  target: string
  /** Environment variables or headers it is given. */
  keys: string[]
  /** `${NAME}` and other references read on the host when an agent starts. */
  references: string[]
}

export interface McpServerForm {
  name: string
  transport: McpServerRow['transport']
  target: string
  /** `NAME=value` for a command, `Name: value` for an address. One per line. */
  values: string
}

type McpAdd = Extract<Command, { type: 'mcp.add' }>

/** Splits a command line the way a shell would for plain words and quotes. It runs nothing and expands nothing. */
export function splitCommandLine(line: string): string[] {
  const words: string[] = []
  let word = ''
  let quote = ''
  let open = false
  for (let index = 0; index < line.length; index++) {
    const character = line[index]!
    if (quote) {
      if (character === quote) quote = ''
      else if (character === '\\' && quote === '"' && (line[index + 1] === '"' || line[index + 1] === '\\')) word += line[++index]
      else word += character
    }
    else if (character === '"' || character === '\'') {
      quote = character
      open = true
    }
    else if (character === '\\' && index + 1 < line.length) {
      word += line[++index]
      open = true
    }
    else if (/\s/u.test(character)) {
      if (open) words.push(word)
      word = ''
      open = false
    }
    else {
      word += character
      open = true
    }
  }
  if (quote) throw new Error('Close the quote in the command.')
  if (open) words.push(word)
  return words
}

function valuePairs(text: string, transport: McpServerRow['transport']): Record<string, string> {
  const separator = transport === 'stdio' ? '=' : ':'
  const pairs: Record<string, string> = {}
  for (const line of text.split('\n').map(line => line.trim()).filter(Boolean)) {
    const at = line.indexOf(separator)
    const name = line.slice(0, at).trim()
    if (at < 1 || !/^[\w-]+$/u.test(name))
      throw new Error(transport === 'stdio' ? 'Write each variable as NAME=value on its own line.' : 'Write each header as Name: value on its own line.')
    pairs[name] = line.slice(at + 1).trim()
  }
  return pairs
}

export function mcpAddCommand(form: McpServerForm, profileId: number): McpAdd {
  const name = form.name.trim()
  // Agents build their tool names from this, so it has to survive as one word.
  if (!/^[\w-]{1,64}$/u.test(name)) throw new Error('Use letters, numbers, dashes, or underscores for the name.')
  const values = valuePairs(form.values, form.transport)
  if (form.transport === 'stdio') {
    const [command, ...args] = splitCommandLine(form.target)
    if (!command) throw new Error('Enter the command that starts this server.')
    return { type: 'mcp.add', profileId, name, transport: 'stdio', command, args, env: values }
  }
  const target = form.target.trim()
  const url = URL.canParse(target) ? new URL(target) : null
  if (!url || !['http:', 'https:'].includes(url.protocol)) throw new Error('Enter the server\'s http or https address.')
  if (url.username || url.password) throw new Error('Put credentials in a header, not in the address.')
  return { type: 'mcp.add', profileId, name, transport: form.transport, url: target, headers: values }
}

/** Lets this profile's agents use the thread tools Harness hosts. */
export function agentToolsCommand(profileId: number): McpAdd {
  return { type: 'mcp.add', profileId, name: 'harness', transport: 'http', url: agentToolsAddress }
}

async function read<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(response.status === 403 ? 'Open Settings on the Harness host to manage MCP servers.' : 'Could not read this profile\'s MCP servers.')
  return await response.json() as T
}

/** A profile's servers, or a thread's with its own choices applied. */
export async function loadMcpServers(scope: { profile: number } | { session: number }): Promise<McpServerRow[]> {
  const query = 'session' in scope ? `session=${scope.session}` : `profile=${scope.profile}`
  return (await read<{ servers: McpServerRow[] }>('/api/mcp/servers?' + query)).servers
}

/** Names each reference the host could not read. A 1Password reference can ask for approval, so this only runs when asked. */
export async function checkMcpSecrets(profileId: number): Promise<string> {
  const { checked, missing } = await read<{ checked: number, missing: Array<{ server: string, raw: string }> }>(`/api/secrets/check?profile=${profileId}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  if (missing.length) return `The host could not read ${missing.map(({ server, raw }) => `${raw} for ${server}`).join(', ')}. Agents start without ${missing.length === 1 ? 'that server' : 'those servers'}.`
  return checked ? 'The host can read every value these servers need.' : 'Turn on a server to check it.'
}
