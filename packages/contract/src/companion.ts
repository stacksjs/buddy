/**
 * What a host tells its phone app.
 *
 * The app cannot fold the event log the way a browser does: it would download
 * every thread's history to show one. It gets finished views instead, and
 * short additions while a reply streams.
 */

import type { ApprovalSelection, DriverKind } from './commands'
import type { InputQuestion } from './input'

export type CompanionNeed = 'approval' | 'input' | 'failed'
export type CompanionShelf = 'pinned' | 'active' | 'settled' | 'snoozed' | 'archived'

export interface CompanionThread {
  id: number
  title: string
  projectId: number
  project: string
  agent: string
  shelf: CompanionShelf
  working: boolean
  needs?: CompanionNeed
  /** When something last happened in it, in milliseconds. */
  at: number
}

export interface CompanionTool {
  id: string
  name: string
  detail?: string
  /** Null while it is still running. */
  ok: boolean | null
}

export interface CompanionTurn {
  id: number
  status: 'pending' | 'running' | 'complete' | 'interrupted' | 'failed'
  prompt: string
  attachments: string[]
  /** Messages sent while the agent was already working. */
  added: string[]
  response: string
  tools: CompanionTool[]
  /** Earlier tools of this turn that were left out. */
  earlierTools: number
}

export type CompanionChoice = ApprovalSelection & { label: string, detail?: string }

export interface CompanionApproval {
  id: number
  tool: string
  detail?: string
  prompt?: string
  choices: CompanionChoice[]
  feedback: boolean
}

export interface CompanionThreadDetail extends CompanionThread {
  approvals: CompanionApproval[]
  questions: Array<{ requestId: string, questions: InputQuestion[] }>
  queue: Array<{ id: string, text: string }>
  queueHeld: boolean
  error?: string
  /** Why a message cannot be sent, when it cannot. */
  readOnly?: string
}

export interface CompanionHost {
  id: string
  name: string
  profiles: Array<{ id: number, name: string }>
  projects: Array<{ id: number, profileId: number, name: string, trusted: boolean }>
}

/** An agent a new thread can start with. */
export interface CompanionAgent {
  key: string
  label: string
  driverKind: DriverKind
  providerInstanceId?: number
  model?: string
}

/** Sent on `/companion/events`, each as the event's data. */
export type CompanionEvent =
  | { type: 'threads', threads: CompanionThread[] }
  /** `reset` replaces every turn the app holds. Otherwise the turns are added or updated. */
  | { type: 'thread', thread: CompanionThreadDetail, turns: CompanionTurn[], earlier: boolean, reset: boolean }
  /** More of a reply. `from` is where it starts, so a missed addition shows. */
  | { type: 'text', threadId: number, turnId: number, from: number, text: string }
  | { type: 'gone', threadId: number }

/** The only commands the phone app may send. */
export const companionCommands = [
  'session.create', 'session.turn.start', 'session.queue.add', 'session.queue.remove', 'session.turn.interrupt',
  'session.approval.respond', 'session.input.respond', 'session.organize',
] as const
