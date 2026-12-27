import { describe, expect, it } from 'bun:test'
import {
  localizedDesktopMenus,
  resolveLocale,
} from '../src/settings-i18n'
import {
  contextWindowTokensFor,
  evaluatePrSettleRules,
  mergeEnvironmentSearchResults,
  shouldAutoCompactOnOverflow,
  validateProviderAttachment,
  validateUrlElicitation,
} from '../src/workspace-parity'

describe('localization', () => {
  it('resolves locales and returns localized desktop menus with fallback to English', () => {
    expect(resolveLocale('de-DE')).toBe('de')
    expect(resolveLocale('zh-Hans-CN')).toBe('zh-CN')
    expect(resolveLocale('unknown-XX')).toBe('en')
    expect(localizedDesktopMenus('ja').settings).toBe('設定')
    expect(localizedDesktopMenus('fr').newThread).toBe('Nouveau fil')
  })
})

describe('thread, composer, transcript, and model parity helpers', () => {
  it('merges cross-environment thread search results preserving exact PR priority', () => {
    const merged = mergeEnvironmentSearchResults([
      [{ environmentId: 'local', environmentName: 'Mac', sessionId: 1, title: 'Auth bug', score: 80, updatedAt: 100 }],
      [{ environmentId: 'remote', environmentName: 'Build Box', sessionId: 9, title: 'Fix #42', score: 50, updatedAt: 50, exactPrMatch: true }],
    ])
    expect(merged.map(r => `${r.environmentId}:${r.sessionId}`)).toEqual(['remote:9', 'local:1'])
  })

  it('evaluates PR-triggered thread auto-settle rules safely', () => {
    const now = 1_700_000_000_000
    const settled = evaluatePrSettleRules([
      { sessionId: 1, prState: 'merged', prSettledAtMs: now - 120_000, activeTurn: false, dirtyWorktree: false },
      { sessionId: 2, prState: 'merged', prSettledAtMs: now - 120_000, activeTurn: false, dirtyWorktree: true },
      { sessionId: 3, prState: 'closed', prSettledAtMs: now - 120_000, activeTurn: false, dirtyWorktree: false },
    ], { settleOnMerged: true, settleOnClosed: false, gracePeriodMs: 60_000 }, now)
    expect(settled).toEqual([{ sessionId: 1, reason: 'pr-merged' }])
  })

  it('validates per-provider attachments, URL elicitation, context windows, and overflow compaction', () => {
    expect(validateProviderAttachment('claude', { mimeType: 'application/pdf', bytes: 1024 })).toEqual({ ok: true })
    expect(validateProviderAttachment('codex', { mimeType: 'application/pdf', bytes: 1024 }).ok).toBe(false)
    expect(validateProviderAttachment('grok', { mimeType: 'image/gif', bytes: 1024 }).ok).toBe(false)

    expect(validateUrlElicitation('https://oauth.example.com/consent')).toMatchObject({ allowed: true, host: 'oauth.example.com' })
    expect(validateUrlElicitation('http://127.0.0.1:8080/steal').allowed).toBe(false)
    expect(validateUrlElicitation('javascript:alert(1)').allowed).toBe(false)

    expect(contextWindowTokensFor('antigravity', 'gemini-2.5-pro')).toBe(1_000_000)
    expect(contextWindowTokensFor('pi', 'claude-sonnet-4')).toBe(200_000)
    expect(shouldAutoCompactOnOverflow('Error: maximum context length exceeded', 0)).toBe(true)
    expect(shouldAutoCompactOnOverflow('Error: maximum context length exceeded', 1)).toBe(false)
  })
})
