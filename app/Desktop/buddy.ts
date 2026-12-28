import { join } from 'node:path'
import process from 'node:process'

/**
 * The `buddy` command, run by the installed app from Resources/app.
 *
 * As in main.ts, programs it starts must not be told to act as Bun. Pointing
 * the runtime at the wrapper lets `buddy stacks` work without Bun installed.
 */
delete process.env.BUN_BE_BUN
process.execPath = join(import.meta.dir, '../../../bun')

const entry = join(import.meta.dir, '../../node_modules/@buddysh/buddy/dist/bin/entry.js')
const { main } = await import(entry) as { main: () => Promise<void> }
await main()
