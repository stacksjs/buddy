import { describe, expect, it } from 'bun:test'
import { mcpAddCommand, splitCommandLine } from '../src/browser-mcp-servers'

describe('adding an MCP server', () => {
  const form = { name: ' github ', transport: 'stdio' as const, target: 'npx -y @modelcontextprotocol/server-github', values: '' }

  it('splits a command line like a shell without running or expanding anything', () => {
    expect(splitCommandLine(`npx -y "my server" --path='/a b' \\$HOME ""`)).toEqual(['npx', '-y', 'my server', '--path=/a b', '$HOME', ''])
    expect(() => splitCommandLine('npx "oops')).toThrow('Close the quote')
  })

  it('builds a command with its variables', () => {
    expect(mcpAddCommand({ ...form, values: 'GITHUB_TOKEN=${GITHUB_TOKEN}\n\nQUERY=a=b' }, 4)).toEqual({
      type: 'mcp.add', profileId: 4, name: 'github', transport: 'stdio', command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '${GITHUB_TOKEN}', QUERY: 'a=b' },
    })
  })

  it('builds an address with its headers', () => {
    expect(mcpAddCommand({ name: 'linear', transport: 'http', target: 'https://mcp.example.test/mcp', values: 'Authorization: Bearer ${TOKEN}' }, 4))
      .toMatchObject({ transport: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } })
  })

  it('explains what is wrong with the form', () => {
    expect(() => mcpAddCommand({ ...form, name: 'my server' }, 4)).toThrow('letters, numbers')
    expect(() => mcpAddCommand({ ...form, target: '  ' }, 4)).toThrow('Enter the command')
    expect(() => mcpAddCommand({ ...form, values: 'GITHUB_TOKEN' }, 4)).toThrow('NAME=value')
    expect(() => mcpAddCommand({ ...form, transport: 'http', target: 'ftp://example.test' }, 4)).toThrow('http or https')
    expect(() => mcpAddCommand({ ...form, transport: 'http', target: 'https://me:secret@example.test' }, 4)).toThrow('header, not in the address')
  })
})
