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

// The package has no export for its command, and a bundler needs the path spelled out.
const { main } = await import('../../node_modules/@buddysh/buddy/dist/bin/entry.js') as { main: () => Promise<void> }
await main()
