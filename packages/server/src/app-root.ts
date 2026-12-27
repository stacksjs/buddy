import { resolve } from 'node:path'

/**
 * The folder that holds Harness itself: its templates, config, and packages.
 *
 * Not the current folder, which is wherever the person or the desktop app
 * started the host from.
 */
export const appRoot = resolve(import.meta.dir, '../../..')
