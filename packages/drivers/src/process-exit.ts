/**
 * Bounded stops. An agent that hangs must not be able to hang the thread with
 * it, so every driver asks politely, waits a fixed time, and then insists.
 */

import type { ChildProcess } from 'node:child_process'

/** How long an agent gets to acknowledge Stop before its process is closed. */
export const STOP_TIMEOUT = 5000
/** How long a process gets to exit after SIGTERM before it is killed. */
const EXIT_TIMEOUT = 2000

/** Whether `work` settled in time. A rejection counts: the wait is over either way. */
export async function settledWithin(work: Promise<unknown>, timeout: number): Promise<boolean> {
  const elapsed = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => elapsed.resolve(false), timeout)
  try {
    return await Promise.race([work.then(() => true, () => true), elapsed.promise])
  }
  finally {
    clearTimeout(timer)
  }
}

/** Close a process's input, ask it to exit, and kill it if it does not. Resolves once it is gone. */
export async function endProcess(child: ChildProcess, timeout = EXIT_TIMEOUT): Promise<void> {
  // No pid means the program never started, so there is no exit to wait for.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
  child.stdin?.end()
  child.kill('SIGTERM')
  if (await settledWithin(exited, timeout)) return
  child.kill('SIGKILL')
  await exited
}
