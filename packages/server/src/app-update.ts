/** Where an installed Harness.app stands with its own updates. */
export interface AppUpdateStatus {
  currentVersion: string
  state: 'unavailable' | 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'installing' | 'installed' | 'error'
  /** False when this copy cannot replace itself, with the reason. */
  selfUpdating: boolean
  reason?: string
  version?: string
  /** 0 to 1 while downloading. */
  progress?: number
  error?: string
}

/** The part of `createSelfUpdateController` from `@stacksjs/desktop` the host uses. */
export interface AppUpdater {
  getStatus: () => Promise<AppUpdateStatus>
  check: () => Promise<AppUpdateStatus>
  downloadAndInstall: () => Promise<AppUpdateStatus>
  relaunch: () => Promise<AppUpdateStatus>
}

export type AppUpdateAction = 'check' | 'install' | 'relaunch'

/** What Settings shows: the version, a sentence, and the button that moves it on. */
export interface AppUpdateView {
  version: string
  sentence: string
  action: AppUpdateAction | null
  label: string
  /** Work is under way, so the page asks again until it is done. */
  busy: boolean
  failed: boolean
}

export const appUpdatePath = '/desktop/update'
const labels: Record<AppUpdateAction, string> = { check: 'Check for updates', install: 'Download and install', relaunch: 'Restart to update' }

export function appUpdateView(status: AppUpdateStatus): AppUpdateView {
  const next = status.version ? `Version ${status.version}` : 'An update'
  const view = (sentence: string, action: AppUpdateAction | null, extra: Partial<AppUpdateView> = {}): AppUpdateView =>
    ({ version: status.currentVersion, sentence, action, label: action ? labels[action] : '', busy: false, failed: false, ...extra })
  switch (status.state) {
    case 'unavailable': return view(status.reason || 'This copy cannot update itself.', null)
    case 'idle': return view('Look for a newer version.', 'check')
    case 'checking': return view('Checking for updates…', 'check', { busy: true })
    case 'current': return view('Harness is up to date.', 'check')
    case 'available': return status.selfUpdating
      ? view(`${next} is available.`, 'install')
      : view(`${next} is available. ${status.reason || 'This copy cannot update itself.'}`, 'check')
    case 'downloading': return view(`Downloading ${status.progress ? `${Math.round(Math.min(1, status.progress) * 100)}%` : 'the update'}…`, 'install', { busy: true })
    case 'installing': return view('Installing the update…', 'install', { busy: true })
    case 'installed': return view(`${next} is installed. Agents that are working stop when Harness restarts.`, 'relaunch')
    case 'error': return view(status.error || 'The update could not be completed.', 'check', { failed: true })
  }
}

/** Start an action. Downloads take minutes, so the answer is where it stands now. */
export async function startAppUpdate(updater: AppUpdater, action: unknown): Promise<AppUpdateView | null> {
  const run = action === 'check' ? updater.check : action === 'install' ? updater.downloadAndInstall : action === 'relaunch' ? updater.relaunch : null
  if (!run) return null
  // The controller keeps a failure in its status, which the page reads next.
  const running = run().catch((error: unknown) => { console.error('Harness could not update itself:', error) })
  if (action === 'check') await running
  else await Bun.sleep(50)
  return appUpdateView(await updater.getStatus())
}
