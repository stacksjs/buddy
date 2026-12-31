import { join } from 'node:path'
import process from 'node:process'
import { appRoot } from '@harness/server/app-root'

/**
 * The `buddy` command, run by the installed app as Resources/app/packages/server/bundle/buddy.js.
 *
 * As in main.ts, programs it starts must not be told to act as Bun. Pointing
 * the runtime at the wrapper lets `buddy stacks` work without Bun installed.
 */
delete process.env.BUN_BE_BUN
process.execPath = join(appRoot, '../bun')

const { main } = await import('@buddysh/buddy/cli')
await main()
