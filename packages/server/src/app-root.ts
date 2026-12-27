import { resolve } from 'node:path'
import process from 'node:process'

/**
 * The folder that holds Harness itself: its templates, config, and packages.
 *
 * Not the current folder, which is wherever the person or the desktop app
 * started the host from.
 */
export const appRoot = resolve(import.meta.dir, '../../..')

/**
 * The folder Harness writes to: its database, attachments, and tokens.
 *
 * A checkout keeps them beside the code. The installed app cannot, since
 * changing anything inside its bundle breaks the signature.
 */
export function dataRoot(): string {
  return resolve(process.env.HARNESS_DATA_DIR || '.')
}

/** The database this host and its commands share. */
export function defaultDatabasePath(): string {
  return process.env.HARNESS_DATA_DIR ? resolve(dataRoot(), 'database/stacks.sqlite') : 'database/stacks.sqlite'
}
