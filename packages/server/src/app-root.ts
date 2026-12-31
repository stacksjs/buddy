import { buddyEnv } from '@buddy/contract'
import { join, resolve } from 'node:path'
import process from 'node:process'

/**
 * The folder that holds Buddy itself: its templates, config, and packages.
 *
 * Not the current folder, which is wherever the person or the desktop app
 * started the host from.
 */
export const appRoot = resolve(import.meta.dir, '../../..')

/**
 * Where `scripts/stage-desktop-app.ts` puts the installed app's code. It is as
 * deep as this folder, so `appRoot` is right in both. A checkout has none.
 */
export const bundleRoot = join(appRoot, 'packages/server/bundle')

/** A browser file prepared for the installed app, which carries no sources to build it from. */
export async function preparedAsset(name: string): Promise<string | null> {
  const file = Bun.file(join(bundleRoot, name))
  return await file.exists() ? file.text() : null
}

/**
 * The folder Buddy writes to: its database, attachments, and tokens.
 *
 * A checkout keeps them beside the code. The installed app cannot, since
 * changing anything inside its bundle breaks the signature.
 */
export function dataRoot(): string {
  return resolve(buddyEnv('DATA_DIR') || '.')
}

/** The database this host and its commands share. */
export function defaultDatabasePath(): string {
  return buddyEnv('DATA_DIR') ? resolve(dataRoot(), 'database/stacks.sqlite') : 'database/stacks.sqlite'
}
