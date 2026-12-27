/**
 * An agent someone added themselves: any program that speaks ACP over stdio.
 *
 * What to run comes from its saved account, so nothing here is specific to one
 * agent. Without an account there is nothing to run.
 */

import type { Driver, DriverConfig, ProbeResult } from './types'
import { createAcpDriver } from './acp'

const agent = createAcpDriver({ kind: 'acp', binary: '', acpArgs: config => [...config.agentArgs ?? []] })

export const CustomAgentDriver: Driver = {
  ...agent,
  /** Only checks that the program is there. An agent need not know `--version`, and running it bare could start anything. */
  async probe({ binaryPath }: DriverConfig): Promise<ProbeResult> {
    if (!binaryPath) return { status: 'unavailable', message: 'Add this agent in Providers settings.' }
    const found = Bun.which(binaryPath, { PATH: process.env.PATH })
    return found ? { status: 'ready', binaryPath: found } : { status: 'unavailable', message: `${binaryPath} is not installed on this host.` }
  },
  create(config) {
    if (!config.binaryPath) throw new Error('This custom agent is no longer saved. Choose another agent.')
    return agent.create(config)
  },
}
