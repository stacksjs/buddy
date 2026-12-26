/**
 * Additional providers: Antigravity, fx, and Muse Code.
 *
 * Antigravity and fx speak ACP over stdio. Muse Code speaks its own session
 * protocol, so it is registered but reports why it cannot run yet.
 *
 * Launch arguments and sign-in commands follow each vendor's CLI reference
 * (antigravity.google/docs/cli/reference, fx.sh/docs/using-fx/cli,
 * dev.meta.ai/docs/muse-code), checked on 2026-12-26.
 */

import type { Driver, DriverConfig, ProbeResult } from './types'
import { createAcpDriver } from './acp'
import { probeBinary, runQuiet } from './cli-driver'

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

const MUSE_UNSUPPORTED = 'Harness cannot run Muse Code yet. Muse Code uses its own session protocol instead of ACP.'

export const MuseDriver: Driver = {
  kind: 'muse',
  async probe(config: DriverConfig): Promise<ProbeResult> {
    const result = await probeBinary(config.binaryPath ?? 'muse', config.home)
    return result.status === 'ready' ? { ...result, status: 'failed', message: MUSE_UNSUPPORTED } : result
  },
  create: () => Promise.reject(new Error(MUSE_UNSUPPORTED)),
}

export const FxDriver: Driver = createAcpDriver({
  kind: 'fx',
  binary: 'fx',
  acpArgs: config => config.model && config.model !== 'default' ? ['acp', '--model', config.model] : ['acp'],
  // fx signs in to each model backend separately, so one signed-out backend
  // does not mean fx is unusable. A refused session carries the hint instead.
  sessionBehavior: { loginHint: 'Run `fx login` to sign in.' },
})
