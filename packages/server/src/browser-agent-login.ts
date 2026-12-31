import type { TerminalTab } from './browser-terminal-dock'
import { decode, encode } from '@harness/contract'
import { agentLoginCommand } from './agent-login'
import { createTerminalDock } from './browser-terminal-dock'

export type AgentLoginPhase = 'connecting' | 'running' | 'finished' | 'failed'

interface AgentLoginOptions {
  url: string
  kind: string
  surface: () => HTMLElement | undefined
  /** `finished` means the command ended well, not that the account works. */
  changed: (phase: AgentLoginPhase, message: string) => void
}

/** The pane key the dialog's one terminal is rendered with. */
export const agentLoginTab: TerminalTab = { key: 'agent-login', started: false }

/**
 * One sign-in, on its own connection. The host ends the command when this
 * connection goes away, so closing the dialog can never leave it waiting.
 */
export function startAgentLogin(options: AgentLoginOptions) {
  const socket = new WebSocket(options.url)
  socket.binaryType = 'arraybuffer'
  let phase: AgentLoginPhase = 'connecting'

  function change(next: AgentLoginPhase, message = ''): void {
    if (phase === 'finished' || phase === 'failed') return
    phase = next
    options.changed(next, message)
  }

  const dock = createTerminalDock({
    target: { login: options.kind },
    surface: options.surface,
    visible: () => true,
    online: () => socket.readyState === WebSocket.OPEN,
    send(frame) {
      if (socket.readyState !== WebSocket.OPEN) return false
      socket.send(encode(frame))
      return true
    },
    started: () => {
      change('running')
      dock.focus(agentLoginTab.key)
    },
    closed: () => {},
    clearFailed: () => {},
    updateStatus: (_key, status) => {
      if (status?.error) change('failed', status.error)
    },
    exited: code => code === 0
      ? change('finished')
      : change('failed', `\`${agentLoginCommand(options.kind)}\` ended before sign-in finished.`),
  })

  socket.addEventListener('open', () => dock.show([agentLoginTab]))
  socket.addEventListener('message', (event) => {
    if (!(event.data instanceof ArrayBuffer)) return
    try { dock.receive(decode(new Uint8Array(event.data)) as Parameters<typeof dock.receive>[0]) }
    catch { /* A frame this page does not understand is not a terminal frame. */ }
  })
  socket.addEventListener('close', () => change('failed', 'The connection to this host closed before sign-in finished.'))

  return {
    keydown: (event: KeyboardEvent) => dock.keydown(agentLoginTab, event),
    paste: (text: string) => dock.pasteText(agentLoginTab.key, text),
    track: (event: Event) => dock.track(agentLoginTab.key, event),
    selectionChanged: () => dock.selectionChanged(),
    dispose() {
      dock.dispose()
      phase = 'failed'
      socket.close()
    },
  }
}
