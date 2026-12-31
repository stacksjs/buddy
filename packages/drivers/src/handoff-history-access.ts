import type { ApprovalSelection } from '@harness/contract'
import type { EventQueue } from './event-queue'
import type { HandoffHistoryQuery, ReadHandoffHistory } from './types'
import { handoffHistoryTool } from './handoff-history-tool'

/** Keeps the provider's MCP connection separate from permission to read a turn. */
export class HandoffHistoryAccess {
  private turn?: { read: ReadHandoffHistory, queue: EventQueue, abort: AbortController }
  private readonly approvals = new Map<string, (allow: boolean) => void>()
  private nextRequest = 0

  constructor(private readonly autoApprove: boolean, private readonly onWait?: (waiting: boolean) => void) {}

  get waiting(): boolean {
    return this.approvals.size > 0
  }

  begin(read: ReadHandoffHistory | undefined, queue: EventQueue): void {
    this.end()
    if (read) this.turn = { read, queue, abort: new AbortController() }
  }

  end(queue?: EventQueue): void {
    if (queue && this.turn?.queue !== queue) return
    this.turn?.abort.abort()
    this.turn = undefined
  }

  respond(requestId: string, allow: boolean, choice?: ApprovalSelection): boolean {
    const settle = this.approvals.get(requestId)
    if (!settle) return false
    settle(allow && (!choice || choice.scope === 'once'))
    return true
  }

  async call(args: HandoffHistoryQuery, signal: AbortSignal): Promise<ReturnType<ReadHandoffHistory>> {
    const turn = this.turn
    if (!turn || turn.queue.closed || signal.aborted || turn.abort.signal.aborted)
      return { error: 'No handoff history is available to this turn.' }
    const requestSignal = AbortSignal.any([signal, turn.abort.signal])
    if (!this.autoApprove) {
      const requestId = `handoff-history:${++this.nextRequest}`
      const allow = await new Promise<boolean>((resolve) => {
        const settle = (approved: boolean) => {
          requestSignal.removeEventListener('abort', abort)
          this.approvals.delete(requestId)
          this.onWait?.(this.waiting)
          resolve(approved)
        }
        const abort = () => {
          settle(false)
          turn.queue.push({ type: 'approval-cancelled', requestId })
        }
        this.approvals.set(requestId, settle)
        requestSignal.addEventListener('abort', abort, { once: true })
        this.onWait?.(true)
        turn.queue.push({ type: 'approval-request', requestId, toolName: handoffHistoryTool.label, args,
          choices: [
            { id: 'allow-once', decision: 'allowed', scope: 'once', label: 'Allow' },
            { id: 'deny-once', decision: 'denied', scope: 'once', label: 'Deny' },
          ] })
      })
      if (!allow) return { error: 'The history request was declined or cancelled.' }
    }
    if (requestSignal.aborted || turn.queue.closed || this.turn !== turn)
      return { error: 'This turn has ended.' }
    return turn.read(args)
  }
}
