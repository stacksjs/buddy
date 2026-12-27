import type { DriverKind } from '@harness/contract'
import type { PtyOptions } from './pty'
import type { ProjectScript } from './project-scripts'
import type { SavedTerminalScope, TerminalHistoryStore } from './terminal-history'
import { Terminal } from '@harness/ansi'
import { Pty } from './pty'
import { terminalHistory } from './terminal-history'

export interface TerminalScope {
  /** 0 for a sign-in, which belongs to the host rather than to a project. */
  workspaceId: number
  login?: DriverKind
  sessionId?: number
  resumeKey?: string
}

interface WorkspaceTerminal<Peer> {
  id: number
  scope: TerminalScope
  shell: 'system' | 'den'
  cols: number
  rows: number
  peers: Set<Peer>
  pty?: Pty
  model?: Terminal
  savedScope?: SavedTerminalScope
  historyDirty?: boolean
  pendingHistory?: ReturnType<typeof setTimeout>
  exit?: { code: number | null }
  stopOnSettle?: boolean
  settleJob?: (code: number | null) => void
  closeOnSuccess?: boolean
}

function savedTerminalScope(scope: TerminalScope): SavedTerminalScope | undefined {
  if (scope.sessionId === undefined || !scope.resumeKey) return
  return { workspaceId: scope.workspaceId, sessionId: scope.sessionId, resumeKey: scope.resumeKey }
}

/** Keep a thread's terminal independent of the sockets that render it. */
export class WorkspaceTerminals<Peer> {
  private readonly terminals = new Map<number, WorkspaceTerminal<Peer>>()
  private nextId = 0

  constructor(
    private readonly send: (peer: Peer, frame: unknown) => void,
    private readonly history: TerminalHistoryStore,
  ) {}

  resume(peer: Peer, scope: TerminalScope): boolean {
    if (!scope.resumeKey) return false
    for (const terminal of this.terminals.values()) {
      if (terminal.scope.workspaceId === scope.workspaceId && terminal.scope.sessionId === scope.sessionId
        && terminal.scope.resumeKey === scope.resumeKey) {
        this.attach(peer, terminal)
        return true
      }
    }
    return false
  }

  savedHistory(scope: TerminalScope): string | undefined {
    const saved = savedTerminalScope(scope)
    if (saved) return this.history.read(saved)
  }

  projectJobTail(scope: SavedTerminalScope): string | undefined {
    for (const terminal of this.terminals.values()) {
      if (terminal.scope.workspaceId !== scope.workspaceId || terminal.scope.sessionId !== scope.sessionId
        || terminal.scope.resumeKey !== scope.resumeKey || !terminal.model) continue
      const viewport = terminal.model.viewport()
      let end = viewport.length
      while (end > 0 && viewport[end - 1]!.every(cell => cell.ch === ' ')) end--
      return viewport.slice(Math.max(0, end - 4), end).map(row => row.map(cell => cell.ch).join('').trimEnd()).join('\n')
    }
  }

  processIds(scope: { workspaceId: number, sessionId: number }): number[] {
    const ids: number[] = []
    for (const terminal of this.terminals.values()) {
      if (terminal.exit || terminal.scope.sessionId !== scope.sessionId || terminal.scope.workspaceId !== scope.workspaceId) continue
      const pid = terminal.pty?.processId
      if (pid !== undefined) ids.push(pid)
    }
    return ids
  }

  open(peer: Peer, scope: TerminalScope, shell: WorkspaceTerminal<Peer>['shell'], options: PtyOptions, saved?: string, script?: ProjectScript): void {
    // Scratch directory creation can yield between the first resume check and opening.
    if (this.resume(peer, scope)) return
    const terminal = this.create(scope, shell, options, saved, script)
    this.attach(peer, terminal, saved !== undefined, script?.autoOpenPreview ? script.previewUrl : undefined)
  }

  runProjectJob(scope: SavedTerminalScope, shell: WorkspaceTerminal<Peer>['shell'], options: PtyOptions, script: ProjectScript, signal: AbortSignal,
    closeOnSuccess = false,
  ): Promise<number | null> {
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve) => {
      const terminal = this.create(scope, shell, options, undefined, script)
      terminal.closeOnSuccess = closeOnSuccess
      const cancel = () => this.finishJob(terminal, null, true)
      terminal.settleJob = (code) => {
        signal.removeEventListener('abort', cancel)
        resolve(code)
      }
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  openProjectHistory(peer: Peer, scope: TerminalScope, shell: WorkspaceTerminal<Peer>['shell'], saved: string, code: number | null): void {
    if (this.resume(peer, scope)) return
    const cols = 80
    const rows = 24
    const model = new Terminal({ cols, rows, ...terminalHistory })
    model.restoreHistory(saved)
    const terminal = { id: ++this.nextId, scope, shell, cols, rows, peers: new Set<Peer>(), model, exit: { code }, savedScope: savedTerminalScope(scope) }
    this.terminals.set(terminal.id, terminal)
    this.attach(peer, terminal)
  }

  private create(scope: TerminalScope, shell: WorkspaceTerminal<Peer>['shell'], options: PtyOptions, saved?: string, script?: ProjectScript): WorkspaceTerminal<Peer> {
    const { cols, rows } = options
    const savedScope = savedTerminalScope(scope)
    const model = savedScope ? new Terminal({ cols, rows, ...terminalHistory }) : undefined
    const restoring = saved !== undefined && model?.restoreHistory(saved) === true
    if (restoring) model?.write('[Host restarted. Previous output restored.]\r\n')
    if (savedScope) {
      try { this.history.register(savedScope) }
      catch (error) {
        if (script) throw error
        this.warnHistory()
      }
    }
    const terminal: WorkspaceTerminal<Peer> = {
      id: ++this.nextId, scope, shell, cols, rows, peers: new Set(), pty: new Pty(options),
      model, savedScope,
      stopOnSettle: script?.stopOnSettle,
    }
    this.terminals.set(terminal.id, terminal)
    terminal.pty!.onData((data) => {
      if (!this.terminals.has(terminal.id)) return
      terminal.model?.write(data)
      if (terminal.model) {
        terminal.historyDirty = true
        terminal.pendingHistory ??= setTimeout(() => this.flushHistory(terminal, true), 500)
      }
      this.broadcast(terminal, { t: 'term-data', termId: terminal.id, data })
    })
    terminal.pty!.onExit(code => this.finishJob(terminal, code))
    return terminal
  }

  private finishJob(terminal: WorkspaceTerminal<Peer>, code: number | null, kill = false): void {
    if (!this.terminals.has(terminal.id) || terminal.exit) return
    terminal.exit = { code }
    if (kill) terminal.pty?.kill()
    this.flushHistory(terminal)
    terminal.settleJob?.(code)
    terminal.settleJob = undefined
    this.broadcast(terminal, { t: 'term-exit', termId: terminal.id, code })
    if (code === 0 && terminal.closeOnSuccess) {
      try {
        if (terminal.savedScope) this.history.remove(terminal.savedScope)
      }
      catch { this.warnHistory() }
      this.remove(terminal)
      return
    }
    if (!terminal.scope.resumeKey) this.terminals.delete(terminal.id)
  }

  private attach(peer: Peer, terminal: WorkspaceTerminal<Peer>, replay = true, openPreview?: string): void {
    terminal.peers.add(peer)
    this.send(peer, {
      t: 'term-opened', termId: terminal.id, workspaceId: terminal.scope.workspaceId,
      shell: terminal.shell, cols: terminal.cols, rows: terminal.rows,
      ...(replay && terminal.model ? { checkpoint: terminal.model.checkpoint() } : {}),
      ...(terminal.exit ? { exit: terminal.exit } : {}),
      ...(openPreview ? { openPreview } : {}),
    })
  }

  private broadcast(terminal: WorkspaceTerminal<Peer>, frame: unknown): void {
    for (const peer of terminal.peers) this.send(peer, frame)
  }

  input(peer: Peer, id: number, data: string): void {
    const terminal = this.terminals.get(id)
    if (terminal?.peers.has(peer) && !terminal.exit) terminal.pty?.write(data)
  }

  clearOutput(peer: Peer, id: number): void {
    const terminal = this.terminals.get(id)
    if (!terminal?.peers.has(peer) || terminal.exit || !terminal.model || !terminal.savedScope) return
    try {
      this.history.write(terminal.savedScope, '[]')
    }
    catch {
      this.send(peer, { t: 'term-clear-error', termId: id })
      return
    }
    clearTimeout(terminal.pendingHistory)
    terminal.pendingHistory = undefined
    terminal.historyDirty = false
    terminal.model.clearOutput()
    this.broadcast(terminal, { t: 'term-cleared', termId: id })
  }

  resize(peer: Peer, id: number, cols: number, rows: number): void {
    const terminal = this.terminals.get(id)
    if (!terminal?.peers.has(peer) || terminal.exit || (terminal.cols === cols && terminal.rows === rows)) return
    terminal.cols = cols
    terminal.rows = rows
    terminal.model?.resize(cols, rows)
    terminal.pty?.resize(cols, rows)
    if (terminal.scope.resumeKey) this.broadcast(terminal, { t: 'term-sized', termId: id, cols, rows })
  }

  close(peer: Peer, id: number): void {
    const terminal = this.terminals.get(id)
    if (!terminal?.peers.has(peer)) return
    try {
      if (terminal.savedScope) this.history.remove(terminal.savedScope)
    }
    catch {
      this.send(peer, { t: 'term-error', termId: terminal.id, message: 'Could not clear this terminal’s saved output. Try ending it again.' })
      return
    }
    this.remove(terminal)
  }

  detach(peer: Peer, id: number): void {
    const terminal = this.terminals.get(id)
    if (terminal?.scope.resumeKey) terminal.peers.delete(peer)
  }

  disconnect(peer: Peer): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.peers.delete(peer) && !terminal.scope.resumeKey) this.remove(terminal)
    }
  }

  stopScriptJobs(sessionId: number): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.scope.sessionId !== sessionId || terminal.exit || !terminal.stopOnSettle) continue
      this.finishJob(terminal, null, true)
    }
  }

  stopProjectJob(scope: SavedTerminalScope): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.scope.workspaceId !== scope.workspaceId || terminal.scope.sessionId !== scope.sessionId
        || terminal.scope.resumeKey !== scope.resumeKey) continue
      this.finishJob(terminal, null, true)
      return
    }
  }

  prune(exists: (scope: TerminalScope) => boolean): void {
    for (const terminal of this.terminals.values()) {
      if (!exists(terminal.scope)) this.remove(terminal)
    }
    try { this.history.prune(exists) }
    catch { this.warnHistory() }
  }

  shutdown(): void {
    for (const terminal of this.terminals.values()) {
      this.flushHistory(terminal)
      // A server stop is a disconnect. Sending term-closed would erase the tab on clients.
      this.remove(terminal, false)
    }
    this.history.close()
  }

  private flushHistory(terminal: WorkspaceTerminal<Peer>, retry = false): void {
    if (!terminal.historyDirty || !terminal.model || !terminal.savedScope) return
    clearTimeout(terminal.pendingHistory)
    terminal.pendingHistory = undefined
    try {
      this.history.write(terminal.savedScope, terminal.model.saveHistory())
      terminal.historyDirty = false
    }
    catch {
      this.warnHistory()
      if (retry) terminal.pendingHistory = setTimeout(() => this.flushHistory(terminal), 1000)
    }
  }

  private warnHistory(): void {
    console.warn('Harness could not update saved terminal history.')
  }

  private remove(terminal: WorkspaceTerminal<Peer>, notify = true): void {
    clearTimeout(terminal.pendingHistory)
    this.terminals.delete(terminal.id)
    if (notify) this.broadcast(terminal, { t: 'term-closed', termId: terminal.id })
    terminal.peers.clear()
    if (!terminal.exit) terminal.pty?.kill()
    terminal.settleJob?.(null)
  }
}
