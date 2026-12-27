import type { HarnessServer } from '@harness/server'
import process from 'node:process'

/**
 * End the process once its host has stopped, whichever way it is asked to.
 *
 * Exiting straight away leaves the agents this host started running with
 * nobody attached. A second signal does exit straight away, because someone
 * who presses Ctrl+C twice means it.
 */
export function stopOnSignal(host: () => Pick<HarnessServer, 'stop'> | undefined): () => void {
  let stopping = false
  const stop = () => {
    if (stopping) process.exit(130)
    stopping = true
    void (host()?.stop() ?? Promise.resolve()).finally(() => process.exit(0))
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop)
  return stop
}
