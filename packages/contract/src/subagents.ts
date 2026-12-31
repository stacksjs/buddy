export type SubagentStatus = 'pending' | 'running' | 'completed' | 'failed' | 'stopped'

export interface Subagent {
  taskId: string
  providerSessionId: string
  status: SubagentStatus
  parentCallId?: string
  title?: string
  summary?: string
}

export type SubagentUpdate =
  | (Omit<Subagent, 'status'> & { kind: 'started' })
  | (Pick<Subagent, 'taskId' | 'providerSessionId' | 'parentCallId' | 'title' | 'summary'> & {
    kind: 'changed'
    status?: SubagentStatus
  })

export interface SubagentReply {
  parentCallId: string
  text: string
}
