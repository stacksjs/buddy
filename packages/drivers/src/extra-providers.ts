/**
 * Additional providers that speak ACP over stdio: Antigravity and fx.
 *
 * Launch arguments and sign-in commands follow each vendor's CLI reference
 * (antigravity.google/docs/cli/reference, fx.sh/docs/using-fx/cli),
 * checked on 2026-12-26.
 */

import type { Driver, DriverConfig, ProbeResult } from './types'
import { createAcpDriver } from './acp'
import { runQuiet } from './cli-driver'

const ANTIGRAVITY_LOGIN = 'Run `agy login`, or set GEMINI_API_KEY on this host.'

const antigravityBase = createAcpDriver({
  kind: 'antigravity',
  binary: 'agy',
  acpArgs: () => ['acp'],
  sessionBehavior: {
    // `--model` belongs to the interactive CLI. The ACP server takes the model
    // as a session option instead.
    configure: config => config.model && config.model !== 'default' ? [{ configId: 'model', value: config.model }] : [],
    loginHint: ANTIGRAVITY_LOGIN,
  },
})

export const AntigravityDriver: Driver = {
  ...antigravityBase,
  async probe(config: DriverConfig): Promise<ProbeResult> {
    const result = await antigravityBase.probe(config)
    // An API key or a Google Cloud project signs in without a saved account.
    if (result.status !== 'ready' || process.env.GEMINI_API_KEY?.trim() || process.env.GOOGLE_CLOUD_PROJECT?.trim()) return result
    // Exits 0 when signed in and 1 otherwise. `agy acp` reuses that sign-in.
    const login = await runQuiet(config.binaryPath ?? 'agy', ['login', '--status'], config.home)
    return login.ok ? result : { ...result, status: 'unauthenticated', message: ANTIGRAVITY_LOGIN }
  },
}

export const FxDriver: Driver = createAcpDriver({
  kind: 'fx',
  binary: 'fx',
  acpArgs: config => config.model && config.model !== 'default' ? ['acp', '--model', config.model] : ['acp'],
  // fx signs in to each model backend separately, so one signed-out backend
  // does not mean fx is unusable. A refused session carries the hint instead.
  sessionBehavior: { loginHint: 'Run `fx login` to sign in.' },
})
