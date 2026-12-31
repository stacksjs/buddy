import type { CodexTurnOptions, DriverKind, IssueReference } from '@harness/contract'
import type { WorkflowDuration } from './duration'
import type { WorkflowJson, WorkflowSignalSchema } from './signals'

export type WorkflowAgentThread = { sessionId: number }
export type WorkflowAgentOptions = {
  brief: string
  returns?: WorkflowSignalSchema
  timeout?: WorkflowDuration
} & (
  | { thread: WorkflowAgentThread, project?: never, driver?: never, providerInstanceId?: never, model?: never, title?: never, isolate?: never, issue?: never, codexTurnOptions?: never }
  | { thread?: never, project?: number | string, driver?: DriverKind, providerInstanceId?: number, model?: string, title?: string, isolate?: boolean, issue?: IssueReference, codexTurnOptions?: CodexTurnOptions }
)

export type WorkflowAgentResult = { value: WorkflowJson, thread: WorkflowAgentThread }
export type WorkflowAgentAttempt = ({ outcome: 'done' } & WorkflowAgentResult)
  | { outcome: 'failed', reason: string, thread?: WorkflowAgentThread }

export type WorkflowAgent = ((name: string, options: WorkflowAgentOptions) => Promise<WorkflowAgentResult>) & {
  try: (name: string, options: WorkflowAgentOptions) => Promise<WorkflowAgentAttempt>
}

export type WorkflowAgentEnding = { ending: 'completed', reply: string }
  | { ending: 'failed' | 'interrupted' | 'timeout', reason: string }

export interface WorkflowAgentRuntime {
  prepare: (input: {
    key: string
    profile: number
    project?: number
    title: string
    options: WorkflowAgentOptions
    brief: string
    ensureAlive: () => void
  }) => Promise<{ sessionId: number, turnId: number, created: boolean, launch: () => void }>
  ending: (sessionId: number, turnId: number) => Promise<WorkflowAgentEnding | null>
  interrupt: (sessionId: number, turnId: number, key: string) => Promise<void>
}
