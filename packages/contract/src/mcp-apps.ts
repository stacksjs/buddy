/**
 * MCP Apps: a page an MCP server supplies to show beside one of its tools.
 *
 * Follows the MCP Apps extension (2026-01-26). Adapted from T3 Code
 * (MIT, T3 Tools Inc.), packages/shared/src/mcpApp.ts.
 */

export const mcpAppMimeType = 'text/html;profile=mcp-app'
export const mcpAppExtension = 'io.modelcontextprotocol/ui'
export const mcpAppHtmlLimit = 5 * 1024 * 1024
/** What the app was asked and answered is kept beside its page. */
export const mcpAppResultLimit = 1024 * 1024

export interface McpAppResult {
  content: unknown[]
  structuredContent?: Record<string, unknown>
  isError?: true
  _meta?: Record<string, unknown>
}

/** The sites an app's server says it needs. */
export interface McpAppSites { connect?: string[], resource?: string[], frame?: string[], base?: string[] }

/** A finished tool call whose server supplied a page for it. */
export interface McpAppCapture {
  server: string
  tool: string
  html: string
  sites: McpAppSites
  border?: boolean
  input: Record<string, unknown>
  result: McpAppResult
}

/** What a thread keeps about an app. The page itself stays out of the event log. */
export interface ThreadMcpApp { id: string, callId: string, server: string, tool: string, border?: boolean }

export interface McpAppTool {
  name: string
  title?: string
  /** False when the server keeps this tool for the agent alone. */
  callable: boolean
  readOnly: boolean
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * The origins a server may name. Only https and wss: an app on plain http could
 * otherwise be pointed at this computer or its network.
 */
const sitePattern = /^(?:https|wss):\/\/(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?$/iu

export function readMcpAppSites(value: unknown): McpAppSites {
  const sites: McpAppSites = {}
  if (!isObject(value)) return sites
  for (const [key, name] of [['connect', 'connectDomains'], ['resource', 'resourceDomains'], ['frame', 'frameDomains'], ['base', 'baseUriDomains']] as const) {
    const listed = value[name]
    if (!Array.isArray(listed)) continue
    const origins = listed.filter((site): site is string => typeof site === 'string' && site.length <= 256 && sitePattern.test(site)
      && !/^\w+:\/\/[\d.]+(?::\d+)?$/u.test(site) && !/\.(?:localhost|local|internal|test)(?::\d+)?$/iu.test(site)).slice(0, 32)
    if (origins.length) sites[key] = origins
  }
  return sites
}

/** The policy the page is served with. Anything the server did not name is refused, Harness included. */
export function mcpAppPolicy({ connect = [], resource = [], frame = [], base = [] }: McpAppSites): string {
  const list = (sites: string[]) => sites.length ? ' ' + sites.join(' ') : ''
  return [
    // Without allow-same-origin the page has no origin of its own, so it cannot use this session.
    'sandbox allow-scripts allow-forms', 'default-src \'none\'', 'script-src \'unsafe-inline\'' + list(resource), 'style-src \'unsafe-inline\'' + list(resource),
    'img-src data: blob:' + list(resource), 'font-src data:' + list(resource), 'media-src data: blob:' + list(resource),
    'connect-src' + (list(connect) || ' \'none\''), 'frame-src blob:' + list(frame), 'object-src \'none\'',
    'base-uri' + (list(base) || ' \'none\''), 'form-action \'none\'', 'frame-ancestors \'self\'',
  ].join('; ')
}

/** The app page among a resource's contents, or null when there is none that can be shown. */
export function readMcpAppPage(contents: unknown, uri: string): Pick<McpAppCapture, 'html' | 'sites' | 'border'> | null {
  if (!Array.isArray(contents)) return null
  for (const item of contents) {
    if (!isObject(item) || (item.uri !== undefined && item.uri !== uri)
      || typeof item.mimeType !== 'string' || item.mimeType.replace(/\s+/gu, '').toLowerCase() !== mcpAppMimeType) continue
    const encoded = typeof item.blob === 'string' ? item.blob : ''
    if (encoded.length > Math.ceil(mcpAppHtmlLimit / 3) * 4) return null
    const html = typeof item.text === 'string' ? item.text : new TextDecoder().decode(Uint8Array.from(safeDecode(encoded), char => char.charCodeAt(0)))
    if (!html.trim()) continue
    if (html.length > mcpAppHtmlLimit || new TextEncoder().encode(html).byteLength > mcpAppHtmlLimit) return null
    const ui = isObject(item._meta) && isObject(item._meta.ui) ? item._meta.ui : {}
    return { html, sites: readMcpAppSites(ui.csp), ...(typeof ui.prefersBorder === 'boolean' ? { border: ui.prefersBorder } : {}) }
  }
  return null
}

function safeDecode(encoded: string): string {
  try { return atob(encoded) }
  catch { return '' }
}

const blockFields = new Map(Object.entries({ text: ['text'], image: ['data', 'mimeType'], audio: ['data', 'mimeType'], resource_link: ['uri', 'name'] }))

/** A result in the shape the standard's own library accepts: one stray null makes it refuse the whole message. */
export function readMcpAppResult(value: unknown): McpAppResult {
  const result = isObject(value) ? value : {}
  const content = (Array.isArray(result.content) ? result.content : []).filter((block) => {
    if (!isObject(block)) return false
    if (block.type === 'resource') return isObject(block.resource) && typeof block.resource.uri === 'string' && (typeof block.resource.text === 'string' || typeof block.resource.blob === 'string')
    return blockFields.get(String(block.type))?.every(field => typeof block[field] === 'string') ?? false
  })
  return {
    content,
    ...(isObject(result.structuredContent) ? { structuredContent: result.structuredContent } : {}),
    ...(result.isError === true ? { isError: true } : {}),
    ...(isObject(result._meta) ? { _meta: result._meta } : {}),
  }
}

export function readMcpAppTool(value: unknown): McpAppTool | null {
  if (!isObject(value) || typeof value.name !== 'string' || !value.name) return null
  const visibility = isObject(value._meta) && isObject(value._meta.ui) ? value._meta.ui.visibility : undefined
  const annotations = isObject(value.annotations) ? value.annotations : {}
  const title = typeof value.title === 'string' && value.title.trim() ? value.title : typeof annotations.title === 'string' ? annotations.title : ''
  return {
    name: value.name, callable: !Array.isArray(visibility) || visibility.includes('app'), readOnly: annotations.readOnlyHint === true,
    ...(title.trim() ? { title: title.trim().slice(0, 200) } : {}),
  }
}
