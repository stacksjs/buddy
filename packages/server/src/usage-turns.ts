import type { DriverKind } from '@harness/contract'
import type { SqliteStore } from '@harness/engine'

export type UsageLog = Pick<SqliteStore, 'usageEvents'>

/** One finished turn, credited to the agent, model, and project it ran with at the time. */
export interface CompletedTurn {
  sessionId: number
  workspaceId: number
  profileId?: number
  driver: DriverKind
  model: string
  at: number
  startedAt: number
  finishedAt: number
  nativeId?: string
  providerTurnId: string | null
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** Millionths of a dollar. */
  cost: number
}

function amount(value: number | null): number {
  return value !== null && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

/** Replays only the events that attribute a turn, so a long log stays cheap to total. */
export function* completedTurns(
  store: UsageLog,
  from: number,
  until: number,
  linked: (driver: DriverKind, nativeId: string, sessionId: number, profileId?: number) => void = () => {},
): Generator<CompletedTurn> {
  const workspaceProfiles = new Map<number, number>()
  const sessions = new Map<number, { workspaceId: number, provider: DriverKind, model: string, startedAt?: number, nativeId?: string }>()
  for (const row of store.usageEvents(from, until)) {
    if (row.type === 'workspace.added') {
      if (row.workspaceId !== null && row.profileId !== null) workspaceProfiles.set(row.workspaceId, row.profileId)
      continue
    }
    if (row.session_id === null) continue
    if (row.type === 'session.created') {
      if (row.workspaceId !== null && row.driverKind)
        sessions.set(row.session_id, { workspaceId: row.workspaceId, provider: row.driverKind, model: row.model ?? '' })
      continue
    }
    const session = sessions.get(row.session_id)
    if (!session) continue
    const profileId = workspaceProfiles.get(session.workspaceId)
    if (row.type === 'session.provider-switched' && row.driverKind) {
      session.provider = row.driverKind
      session.model = row.model ?? ''
      delete session.nativeId
    }
    if ((row.type === 'session.provider-bound' || row.type === 'session.fork-finished') && row.providerSessionId) {
      session.nativeId = row.providerSessionId
      linked(session.provider, session.nativeId, row.session_id, profileId)
    }
    if (row.type === 'turn.started') {
      if (row.model) session.model = row.model
      session.startedAt = row.recordedAt ?? row.at
    }
    if (row.type !== 'turn.completed') continue
    const finishedAt = row.recordedAt === null ? row.at : Math.max(row.at, row.recordedAt + 999)
    yield {
      sessionId: row.session_id,
      workspaceId: session.workspaceId,
      profileId,
      driver: session.provider,
      model: session.model,
      at: row.at,
      startedAt: Math.min(session.startedAt ?? finishedAt, finishedAt),
      finishedAt,
      nativeId: session.nativeId,
      providerTurnId: row.providerTurnId,
      input: amount(row.tokensIn),
      output: amount(row.tokensOut),
      cacheRead: amount(row.cacheRead),
      cacheWrite: amount(row.cacheWrite),
      cost: amount(row.cost),
    }
  }
}
