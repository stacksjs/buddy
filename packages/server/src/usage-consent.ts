/**
 * Explicit user consent store before Harness reads an agent CLI's native usage
 * history or sign-in files on the host (T3 Code v0.1.18 #43948).
 */

import type { Database } from 'bun:sqlite'

export const NATIVE_CONSENT_SCOPES = ['usage-history', 'sign-in'] as const
export type NativeConsentScope = typeof NATIVE_CONSENT_SCOPES[number]

export interface NativeConsentRecord {
  provider: string
  scope: NativeConsentScope
  granted: boolean
  updatedAt: number
}

type ConsentRow = {
  provider: string
  scope: string
  granted: number
  updated_at: number
}

const VALID_PROVIDER = /^[a-z0-9_-]{1,48}$/u

export class NativeHistoryConsentStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_native_history_consent (
        provider TEXT NOT NULL,
        scope TEXT NOT NULL,
        granted INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, scope)
      );
    `)
  }

  setConsent(provider: string, scope: NativeConsentScope, granted: boolean, now = Date.now()): NativeConsentRecord {
    const clean = provider.trim().toLowerCase()
    if (!VALID_PROVIDER.test(clean)) throw new Error('Invalid provider identifier.')
    if (!NATIVE_CONSENT_SCOPES.includes(scope)) throw new Error('Invalid consent scope.')
    this.db.query(`INSERT INTO harness_native_history_consent (provider, scope, granted, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(provider, scope) DO UPDATE SET granted = excluded.granted, updated_at = excluded.updated_at`)
      .run(clean, scope, granted ? 1 : 0, now)
    return { provider: clean, scope, granted, updatedAt: now }
  }

  hasConsent(provider: string, scope: NativeConsentScope): boolean {
    const clean = provider.trim().toLowerCase()
    const row = this.db.query<{ granted: number }, [string, string]>(
      'SELECT granted FROM harness_native_history_consent WHERE provider = ? AND scope = ?',
    ).get(clean, scope)
    return row?.granted === 1
  }

  list(): NativeConsentRecord[] {
    return this.db.query<ConsentRow, []>(
      'SELECT provider, scope, granted, updated_at FROM harness_native_history_consent ORDER BY provider, scope',
    ).all().map(row => ({
      provider: row.provider,
      scope: row.scope as NativeConsentScope,
      granted: row.granted === 1,
      updatedAt: row.updated_at,
    }))
  }
}
