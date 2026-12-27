import type { AppUpdater, AppUpdateStatus } from '../src/app-update'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appUpdatePath, appUpdateView, startAppUpdate } from '../src/app-update'
import { serve } from '../src/server'
import { prepareDatabase } from './fixtures/host'

const idle: AppUpdateStatus = { currentVersion: '1.0.0', state: 'idle', selfUpdating: true }

describe('app updates', () => {
  it('offers the one step that comes next', () => {
    const step = (status: Partial<AppUpdateStatus>) => {
      const { action, busy, sentence } = appUpdateView({ ...idle, ...status })
      return [action, busy, sentence]
    }
    expect(step({})).toEqual(['check', false, 'Look for a newer version.'])
    expect(step({ state: 'checking' })).toEqual(['check', true, 'Checking for updates…'])
    expect(step({ state: 'available', version: '1.1.0' })).toEqual(['install', false, 'Version 1.1.0 is available.'])
    expect(step({ state: 'downloading', progress: 0.424 })).toEqual(['install', true, 'Downloading 42%…'])
    expect(step({ state: 'installed', version: '1.1.0' })[0]).toBe('relaunch')
    expect(step({ state: 'unavailable', reason: 'Move Harness to Applications.' })).toEqual([null, false, 'Move Harness to Applications.'])
  })

  it('never offers to install where the app cannot replace itself', () => {
    expect(appUpdateView({ ...idle, state: 'available', version: '1.1.0', selfUpdating: false, reason: 'The app is not signed.' }))
      .toMatchObject({ action: 'check', sentence: 'Version 1.1.0 is available. The app is not signed.' })
  })

  it('reports a long install without waiting for it, and keeps a failure to itself', async () => {
    let status: AppUpdateStatus = { ...idle, state: 'available', version: '1.1.0' }
    const updater: AppUpdater = {
      getStatus: async () => status,
      check: async () => { status = { ...idle, state: 'error', error: 'Offline.' }; throw new Error('Offline.') },
      downloadAndInstall: () => { status = { ...status, state: 'downloading', progress: 0.1 }; return new Promise(() => {}) },
      relaunch: async () => status,
    }
    expect(await startAppUpdate(updater, 'install')).toMatchObject({ busy: true, sentence: 'Downloading 10%…' })
    expect(await startAppUpdate(updater, 'check')).toMatchObject({ failed: true, sentence: 'Offline.' })
    expect(await startAppUpdate(updater, 'erase')).toBeNull()
  })

  it('answers only the installed app, from its own window', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'harness-app-update-'))
    const steps: string[] = []
    const step = (name: string) => async () => { steps.push(name); return idle }
    const appUpdater: AppUpdater = { getStatus: async () => idle, check: step('check'), downloadAndInstall: step('install'), relaunch: step('relaunch') }
    const hosts = await Promise.all([appUpdater, undefined].map((updater, index) => {
      const databasePath = join(directory, `${index}.sqlite`)
      prepareDatabase(databasePath)
      return serve({ port: 0, databasePath, appUpdater: updater })
    }))
    const [app, checkout] = hosts.map(host => `http://127.0.0.1:${host!.server.port}`) as [string, string]
    const post = (origin: string | undefined, action: string) => fetch(app + appUpdatePath, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ action }),
    }).then(response => response.status)
    try {
      expect((await fetch(checkout + appUpdatePath)).status).toBe(404)
      expect(await (await fetch(app + appUpdatePath)).json()).toMatchObject({ version: '1.0.0', action: 'check' })
      // Another site open in this computer's browser can send a request, but not from this origin.
      expect(await post('https://example.com', 'install')).toBe(403)
      expect(await post(undefined, 'install')).toBe(403)
      expect(await post(app, 'erase')).toBe(400)
      expect(steps).toEqual([])
      expect(await post(app, 'check')).toBe(200)
      expect(steps).toEqual(['check'])
    }
    finally {
      for (const host of hosts) host!.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('is out of reach of a paired device', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'harness-app-update-'))
    const databasePath = join(directory, 'host.sqlite')
    prepareDatabase(databasePath)
    const refuse = async (): Promise<AppUpdateStatus> => { throw new Error('A paired device reached the updater.') }
    const host = await serve({
      port: 0, remote: true, databasePath, localTokenPath: join(directory, 'token'),
      appUpdater: { getStatus: async () => idle, check: refuse, downloadAndInstall: refuse, relaunch: refuse },
    })
    try {
      const origin = `http://127.0.0.1:${host.server.port}`
      const paired = await host.access!.redeem(host.access!.openPairing().code, 'Phone')
      if (!paired.ok) throw new Error(paired.reason)
      const status = (token: string, init: RequestInit = {}) =>
        fetch(origin + appUpdatePath, { ...init, headers: { origin, cookie: `harness_token=${token}` } }).then(response => response.status)
      expect(await status(host.access!.localToken)).toBe(200)
      expect(await status(paired.token)).toBe(403)
      expect(await status(paired.token, { method: 'POST', body: '{"action":"install"}' })).toBe(403)
    }
    finally {
      host.stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
