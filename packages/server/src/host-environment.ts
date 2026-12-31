import process from 'node:process'

/**
 * Bun loads the checkout's .env into the host, and every agent, terminal and
 * project script starts with the host's environment. The host has no use for
 * the keys that sign and send a release, so it lets go of them first.
 *
 * Bun.spawn without `env` starts a child with the variables the host itself was
 * started with, so a child only misses these when it is given `process.env`.
 */
const RELEASE_KEY = /^(?:APPLE_IOS|APP_STORE_CONNECT)_/

export function dropReleaseKeys(environment: NodeJS.ProcessEnv = process.env): void {
  for (const name of Object.keys(environment)) {
    if (RELEASE_KEY.test(name))
      delete environment[name]
  }
}
