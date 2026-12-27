import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateTextTokens, evaluateContextBudget, resolveModelContextWindow } from '../src/context-budget'
import { classifyListeningPort, parseLsofListeners, parseSsListeners } from '../src/port-scanner'
import { BUILTIN_PROMPT_TEMPLATES, extractTemplateVariables, loadWorkspacePromptTemplates, renderPromptTemplate } from '../src/prompt-templates'
import { detectActiveRuntimeKind, formatToolchainSummary, probeRuntimeToolchain } from '../src/runtime-toolchain'
import { buildThreadExportBundle, renderThreadMarkdown, safeExportFilename, THREAD_EXPORT_SCHEMA, validateImportedThreadBundle } from '../src/thread-export'

describe('runtime toolchain health probe', () => {
  it('identifies active runtime kind from executable path', () => {
    expect(detectActiveRuntimeKind('/usr/local/bin/home')).toBe('home')
    expect(detectActiveRuntimeKind('/Users/dev/.local/bin/hm')).toBe('home')
    expect(detectActiveRuntimeKind('/Users/dev/.pantry/bin/bun')).toBe('bun')
    expect(detectActiveRuntimeKind('/usr/bin/node')).toBe('node')
  })

  it('reports optimal health when Home, home tsc, and Pantry are ready', () => {
    const health = probeRuntimeToolchain({
      execPath: '/usr/local/bin/home',
      cwd: '/workspace',
      run: (cmd, args) => {
        if (cmd === '/usr/local/bin/home' && args[0] === '--version') return { ok: true, output: '0.1.1' }
        if (cmd === '/usr/local/bin/home' && args[0] === 'tsc') return { ok: true, output: 'Version 5.9.0' }
        if (cmd === 'pantry' && args[0] === '--version') return { ok: true, output: 'pantry 0.11.239' }
        return { ok: false, output: '' }
      },
      exists: p => p.endsWith('pantry.lock'),
      readFile: () => '{"version": 1, "packages": {}}',
    })
    expect(health.activeRuntime).toBe('home')
    expect(health.homeAvailable).toBe(true)
    expect(health.homeTscAvailable).toBe(true)
    expect(health.pantryAvailable).toBe(true)
    expect(health.pantryLockValid).toBe(true)
    expect(health.status).toBe('optimal')
    expect(health.notes).toEqual([])
    expect(formatToolchainSummary(health)).toContain('runtime=home')
    expect(formatToolchainSummary(health)).toContain('home-tsc=ready')
  })

  it('flags degraded status when Home or Pantry is missing', () => {
    const health = probeRuntimeToolchain({
      execPath: '/usr/local/bin/bun',
      cwd: '/workspace',
      run: () => ({ ok: false, output: '' }),
      exists: () => false,
      readFile: () => '',
    })
    expect(health.activeRuntime).toBe('bun')
    expect(health.status).toBe('degraded')
    expect(health.notes.length).toBeGreaterThanOrEqual(2)
  })
})

describe('thread export and portable import', () => {
  it('builds a versioned bundle, renders markdown, and round-trips through validation', () => {
    const bundle = buildThreadExportBundle({
      id: 7,
      title: 'Fix Home\x00 Runtime',
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      tags: ['runtime', 'home'],
      createdAt: 1700000000000,
      updatedAt: 1700000060000,
      turns: [
        {
          id: 1,
          prompt: 'Check the runtime bootstrap',
          response: 'Fixed TextEncoder guard in tool_bun_extras.js.',
          status: 'completed',
          createdAt: 1700000001000,
          completedAt: 1700000005000,
          inputTokens: 1200,
          outputTokens: 350,
          costMicros: 8400,
          toolCalls: [{ name: 'read_file', status: 'completed', summary: 'tool_bun_extras.js' }],
        },
      ],
    }, new Date('2026-12-26T20:00:00.000Z'))

    expect(bundle.schema).toBe(THREAD_EXPORT_SCHEMA)
    expect(bundle.thread.title).toBe('Fix Home Runtime')
    expect(bundle.totals).toEqual({ turns: 1, inputTokens: 1200, outputTokens: 350, costMicros: 8400 })
    expect(safeExportFilename(bundle.thread.title, 'md')).toBe('fix-home-runtime.md')

    const md = renderThreadMarkdown(bundle)
    expect(md).toContain('# Fix Home Runtime')
    expect(md).toContain('`read_file` (completed): tool_bun_extras.js')

    const imported = validateImportedThreadBundle(JSON.stringify(bundle))
    expect(imported.ok).toBe(true)
    if (imported.ok) {
      expect(imported.bundle.turns).toHaveLength(1)
      expect(imported.warnings).toEqual([])
    }
  })

  it('rejects unsupported schemas and malformed payloads', () => {
    const badSchema = validateImportedThreadBundle({ schema: 'other.v9', thread: {}, turns: [] })
    expect(badSchema.ok).toBe(false)
    const badJson = validateImportedThreadBundle('{not valid json')
    expect(badJson.ok).toBe(false)
  })
})

describe('context window budget and compaction advisor', () => {
  it('resolves known model context windows and estimates token counts', () => {
    expect(resolveModelContextWindow('claude-sonnet-4-6')).toBe(200_000)
    expect(resolveModelContextWindow('gpt-5-codex')).toBe(400_000)
    expect(resolveModelContextWindow('gemini-2.5-pro')).toBe(1_000_000)
    expect(resolveModelContextWindow('grok-4')).toBe(256_000)
    expect(estimateTextTokens('12345678')).toBe(2)
  })

  it('flags warning/critical usage and ranks compaction recommendations by token savings', () => {
    const report = evaluateContextBudget({
      model: 'claude-sonnet-4-6',
      systemTokens: 12_000,
      conversationTokens: 60_000,
      toolOutputTokens: 90_000,
      attachmentTokens: 24_000,
      turnCount: 10,
    })
    expect(report.status).toBe('critical')
    expect(report.usedTokens).toBe(186_000)
    expect(report.headroomTokens).toBe(14_000)
    expect(report.estimatedRemainingTurns).toBe(0)
    expect(report.recommendations.map(r => r.action)).toEqual([
      'compact-tool-outputs',
      'summarize-older-turns',
      'prune-attachments',
    ])
  })
})

describe('prompt templates and slash macros', () => {
  it('extracts variables, applies defaults, and reports missing required variables', () => {
    const vars = extractTemplateVariables('Check {{target}} on {{branch:main}}')
    expect(vars).toEqual([
      { name: 'target', defaultValue: undefined, required: true },
      { name: 'branch', defaultValue: 'main', required: false },
    ])

    const explain = BUILTIN_PROMPT_TEMPLATES.find(t => t.id === 'explain')!
    expect(renderPromptTemplate(explain, {}).missingVariables).toEqual(['target'])
    const rendered = renderPromptTemplate(explain, { target: 'packages/server/src/server.ts' })
    expect(rendered.missingVariables).toEqual([])
    expect(rendered.text).toContain('packages/server/src/server.ts')
  })

  it('loads workspace markdown templates from .harness/prompts and overrides builtins by id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-prompts-'))
    try {
      mkdirSync(join(dir, '.harness', 'prompts'), { recursive: true })
      writeFileSync(join(dir, '.harness', 'prompts', 'deploy-check.md'), [
        '---',
        'title: Deploy Readiness',
        'description: Verify release checklist',
        'shortcut: /deploy-check',
        'tags: [release, ops]',
        '---',
        'Verify release {{tag:v0.1.1}} is green across lint, typecheck, and tests.',
      ].join('\n'))

      const templates = loadWorkspacePromptTemplates(dir)
      const custom = templates.find(t => t.id === 'deploy-check')
      expect(custom).toBeDefined()
      expect(custom?.source).toBe('workspace')
      expect(custom?.tags).toEqual(['release', 'ops'])
      expect(renderPromptTemplate(custom!, {}).text).toContain('v0.1.1')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('localhost dev-server port discovery', () => {
  it('parses macOS lsof output, excludes Harness own port, and ranks HTTP dev servers first', () => {
    const sample = [
      'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'postgres  420 chris   7u  IPv4 0x1234      0t0  TCP 127.0.0.1:5432 (LISTEN)',
      'home      910 chris  12u  IPv4 0x5678      0t0  TCP 127.0.0.1:5173 (LISTEN)',
      'home      911 chris  13u  IPv4 0x9999      0t0  TCP *:3000 (LISTEN)',
      'home      912 chris  14u  IPv4 0xaaaa      0t0  TCP 127.0.0.1:4444 (LISTEN)',
    ].join('\n')

    const ports = parseLsofListeners(sample, new Set([4444]))
    expect(ports.map(p => p.port)).toEqual([3000, 5173, 5432])
    expect(ports[0]?.url).toBe('http://127.0.0.1:3000/')
    expect(ports[1]?.label).toBe('Vite (5173)')
    expect(ports[2]?.likelyHttp).toBe(false)
  })

  it('parses Linux ss -tlnp output cleanly', () => {
    const sample = [
      'State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process',
      'LISTEN 0      511    127.0.0.1:4321     0.0.0.0:*         users:(("home",pid=222,fd=19))',
      'LISTEN 0      128    [::1]:6379         [::]:*            users:(("redis-server",pid=333,fd=6))',
    ].join('\n')

    const ports = parseSsListeners(sample)
    expect(ports.map(p => p.port)).toEqual([4321, 6379])
    expect(ports[0]?.label).toBe('Astro (4321)')
    expect(ports[1]?.likelyHttp).toBe(false)
    expect(classifyListeningPort(8787, 'wrangler').label).toBe('Wrangler / Workers (8787)')
  })
})
