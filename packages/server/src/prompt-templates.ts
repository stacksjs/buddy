/**
 * Reusable parameterized prompt template library and workspace slash macros.
 *
 * Combines curated built-in prompts with workspace-local markdown templates in
 * `.harness/prompts/*.md` (YAML-like frontmatter + `{{variable}}` placeholders).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

export interface PromptTemplateVariable {
  name: string
  defaultValue?: string
  required: boolean
}

export interface PromptTemplate {
  id: string
  title: string
  description: string
  shortcut: string
  source: 'builtin' | 'workspace'
  tags: string[]
  body: string
  variables: PromptTemplateVariable[]
}

export interface RenderedPromptTemplate {
  id: string
  text: string
  missingVariables: string[]
}

const VAR_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)(?:\s*:\s*([^}]*))?\s*\}\}/gu

export function extractTemplateVariables(body: string): PromptTemplateVariable[] {
  const byName = new Map<string, PromptTemplateVariable>()
  for (const match of body.matchAll(VAR_RE)) {
    const name = match[1]!
    const hasDefault = match[2] !== undefined
    const defaultValue = hasDefault ? match[2]!.trim() : undefined
    const existing = byName.get(name)
    if (!existing) {
      byName.set(name, { name, defaultValue, required: !hasDefault })
    }
    else if (hasDefault && existing.defaultValue === undefined) {
      existing.defaultValue = defaultValue
      existing.required = false
    }
  }
  return Array.from(byName.values())
}

export function renderPromptTemplate(
  template: PromptTemplate,
  values: Record<string, string | undefined> = {},
): RenderedPromptTemplate {
  const missing = new Set<string>()
  const text = template.body.replace(VAR_RE, (full, name: string, fallback?: string) => {
    const provided = values[name]
    if (typeof provided === 'string' && provided.length > 0) return provided
    if (fallback !== undefined) return fallback.trim()
    missing.add(name)
    return full
  })
  return {
    id: template.id,
    text,
    missingVariables: Array.from(missing),
  }
}

function makeBuiltin(
  id: string,
  title: string,
  description: string,
  shortcut: string,
  tags: string[],
  body: string,
): PromptTemplate {
  return {
    id,
    title,
    description,
    shortcut,
    source: 'builtin',
    tags,
    body,
    variables: extractTemplateVariables(body),
  }
}

export const BUILTIN_PROMPT_TEMPLATES: readonly PromptTemplate[] = [
  makeBuiltin(
    'review',
    'Code Review',
    'Review the current diff for correctness, security, and edge cases.',
    '/review',
    ['review', 'quality'],
    'Review the changes on branch {{branch:HEAD}} focusing on correctness, regressions, security risks, and missing tests. Group findings by severity and cite exact file paths and line numbers.',
  ),
  makeBuiltin(
    'fix-tests',
    'Fix Failing Tests',
    'Diagnose failing tests and implement the minimal root-cause fix.',
    '/fix-tests',
    ['testing', 'debugging'],
    'Run {{command:home test}}, diagnose every failing test to its root cause, fix the underlying bug without weakening assertions, and re-run to verify all tests pass.',
  ),
  makeBuiltin(
    'explain',
    'Explain Module',
    'Trace architecture, data flow, and invariants for a file or symbol.',
    '/explain',
    ['onboarding', 'docs'],
    'Explain how {{target}} works: its responsibilities, key data structures, control flow, edge cases, and how callers interact with it.',
  ),
  makeBuiltin(
    'security-audit',
    'Security Audit',
    'Check a path or diff for injection, authz, path traversal, and secret leaks.',
    '/security-audit',
    ['security'],
    'Audit {{scope:the changed files}} for command injection, SQL injection, path traversal, SSRF, broken authz checks, and leaked secrets. Report concrete exploit paths and minimal fixes.',
  ),
  makeBuiltin(
    'perf-profile',
    'Performance Profile',
    'Identify hot paths, unnecessary allocations, and N+1 queries.',
    '/perf-profile',
    ['performance'],
    'Inspect {{scope:the target module}} for algorithmic bottlenecks, redundant I/O, N+1 queries, and memory retention. Propose measurable optimizations with tradeoffs.',
  ),
]

function parseFrontmatter(raw: string): { meta: Record<string, string>, body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw)
  if (!match) return { meta: {}, body: raw.trim() }
  const meta: Record<string, string> = {}
  for (const line of match[1]!.split(/\r?\n/u)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim().replace(/^['"]|['"]$/gu, '')
    if (key) meta[key] = value
  }
  return { meta, body: match[2]!.trim() }
}

export function loadWorkspacePromptTemplates(workspacePath?: string): PromptTemplate[] {
  const byId = new Map<string, PromptTemplate>()
  for (const tpl of BUILTIN_PROMPT_TEMPLATES) byId.set(tpl.id, tpl)

  if (!workspacePath) return Array.from(byId.values())
  const promptsDir = resolve(workspacePath, '.harness', 'prompts')
  if (!existsSync(promptsDir)) return Array.from(byId.values())

  let entries: string[] = []
  try {
    entries = readdirSync(promptsDir).filter(f => f.endsWith('.md')).sort()
  }
  catch {
    return Array.from(byId.values())
  }

  for (const file of entries.slice(0, 100)) {
    const full = resolve(promptsDir, file)
    if (!full.startsWith(`${promptsDir}/`) && full !== promptsDir) continue
    let raw = ''
    try {
      raw = readFileSync(full, 'utf8')
    }
    catch {
      continue
    }
    const { meta, body } = parseFrontmatter(raw)
    if (!body) continue
    const stem = basename(file, '.md').toLowerCase().replace(/[^a-z0-9_-]+/gu, '-')
    if (!stem) continue
    const tags = (meta.tags ?? '')
      .replace(/^\[|\]$/gu, '')
      .split(',')
      .map(s => s.trim().replace(/^['"]|['"]$/gu, ''))
      .filter(Boolean)
    const shortcut = meta.shortcut
      ? (meta.shortcut.startsWith('/') ? meta.shortcut : `/${meta.shortcut}`)
      : `/${stem}`
    byId.set(stem, {
      id: stem,
      title: meta.title || stem,
      description: meta.description || `Workspace prompt from .harness/prompts/${file}`,
      shortcut,
      source: 'workspace',
      tags,
      body,
      variables: extractTemplateVariables(body),
    })
  }

  return Array.from(byId.values())
}
