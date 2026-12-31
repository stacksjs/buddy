/**
 * Probing helpers shared by the drivers.
 *
 * This file used to hold the "registered, not absent" stubs for the CLIs
 * harness could not drive yet. All five providers have real transports now
 * (M5), so what remains is the probing machinery they share: a driver's first
 * question is always "is the binary here, and is it signed in?", and both
 * checks must resolve rather than throw — the registry probes every driver at
 * startup, and one that throws takes the server down instead of reporting
 * itself unavailable.
 */

import type { ProbeResult } from './types'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

export function providerConfigPath(workspacePath: string, path: string): string {
  const expanded = path === '~' || path.startsWith('~/') || path.startsWith('~\\')
    ? join(homedir(), path.slice(2))
    : path
  return resolve(workspacePath, expanded)
}

/**
 * Run `<binary> --version` to decide installed-or-not, with a timeout.
 *
 * `label` is what the messages name, and it defaults to the executable's own
 * basename rather than the path it was resolved from. These messages reach the
 * client through the provider catalog, which carries no account binary or home
 * paths, and a named account's executable is an absolute path.
 */
async function probeBinary(binary: string, home?: string, environment = process.env, label = basename(binary)): Promise<ProbeResult> {
  return new Promise<ProbeResult>((resolve) => {
    let settled = false
    const finish = (result: ProbeResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, ['--version'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: home ? { ...environment, HOME: home } : environment,
      })
    }
    catch {
      return finish({ status: 'unavailable', message: `${label} is not installed` })
    }

    // A CLI that hangs on `--version` is not usable, and the probe runs at
    // startup for every driver — so it must not be able to stall boot.
    const timer = setTimeout(() => {
      finish({ status: 'failed', message: `${label} --version did not return within 5s` })
      child.kill()
      child.stdout?.destroy()
    }, 5000)

    let out = ''
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { out += chunk })
    child.on('error', () => {
      clearTimeout(timer)
      finish({ status: 'unavailable', message: `${label} is not installed` })
    })
    // The exit event can arrive before stdout has finished delivering data.
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0)
        return finish({ status: 'failed', message: `${label} --version exited ${code}` })
      finish({ status: 'ready', version: out.trim().split('\n')[0], binaryPath: binary })
    })
  })
}

/**
 * Run a CLI subcommand for its output, never for its side effects.
 *
 * Shared by the probes that have to ask a CLI about its own auth state
 * (`codex login status`, `cursor-agent status`, `grok models`) — a hung or
 * missing binary resolves `ok: false` rather than throwing, because probes
 * must not crash.
 */
export function runQuiet(binary: string, args: string[], home?: string, environment = process.env, seconds = 5): Promise<{ ok: boolean, output: string }> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: home ? { ...environment, HOME: home } : environment,
    })
    let output = ''
    const timer = setTimeout(() => {
      resolve({ ok: false, output })
      child.kill()
      child.stdout?.destroy()
    }, seconds * 1000)
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { output += chunk })
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, output }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, output })
    })
  })
}

export { probeBinary }
