import type { Verification } from '../agent/stacked'
import type { FileChange, PackageUpdate } from '../types'
import { dirname, join } from 'node:path'
import { IsolationUnavailableError, runIsolated } from '../agent/sandbox'
import { verifyChanges } from '../agent/stacked'
import { buildShellEnv } from '../agent/tools/shell'
import { fileChangeBytes, normalizeRepositoryPath } from '../utils/file-changes'
import { lockFileFor } from '../utils/lock-file'

const INSTALL_TIMEOUT_MS = 10 * 60_000

/** Installs the manifests as they are, whatever the lock file says. */
const INSTALL_COMMANDS = {
  bun: ['bun', 'install'],
  pnpm: ['pnpm', 'install', '--no-frozen-lockfile'],
  yarn: ['yarn', 'install'],
  npm: ['npm', 'install', '--no-audit', '--no-fund'],
} as const

/** Whether an upgrade works, or why nobody can tell. */
export interface UpgradeVerification extends Verification {
  /** Why the tests say nothing about the upgrade */
  reason?: string
}

/** A checkout an upgrade is tried out in. */
export interface UpgradeTrial {
  /** Install the new versions, returning why that was not possible */
  install: () => Promise<string | null>
  /** Install again and run the tests against the new versions */
  verify: () => Promise<UpgradeVerification>
}

/**
 * Try an upgrade out: install the versions it moves to and run the tests.
 *
 * Tests that pass against the version already installed say nothing about the
 * new one, so without an install there is no verdict either.
 *
 * @param workspace - Throwaway checkout to install into
 * @param updates - The major updates being tried
 * @param manifests - Manifest changes that declare the new versions
 * @param options - Whether commands may run without isolation
 * @param options.allowUnisolatedCommands - Run them even where they could read
 * Buddy's credentials
 * @returns The two steps, to run before and after migrating
 * @example
 * ```ts
 * const trial = createUpgradeTrial(snapshot.path, majors, manifestChanges)
 * await trial.install()
 * const { passed } = await trial.verify()
 * ```
 */
export function createUpgradeTrial(
  workspace: string,
  updates: PackageUpdate[],
  manifests: FileChange[],
  options: { allowUnisolatedCommands?: boolean } = {},
): UpgradeTrial {
  const install = async (): Promise<string | null> => {
    if (updates.some(update => !/(?:^|\/)package\.json$/.test(update.file)))
      return 'Buddy can only install JavaScript packages to test them'

    // What ships is the generated manifest, whatever the migration made of it.
    for (const file of manifests)
      await Bun.write(join(workspace, normalizeRepositoryPath(file.path)), fileChangeBytes(file))

    for (const dir of projectDirs(workspace, updates)) {
      const manager = managerOf(dir)
      const command = [...INSTALL_COMMANDS[manager]]
      if (!Bun.which(manager))
        return `${manager} is not installed here`

      try {
        const result = await runIsolated(command, {
          workspace: dir,
          timeoutMs: INSTALL_TIMEOUT_MS,
          // Without CI set, because package managers then refuse to change the
          // lock file. Yarn 2+ also looks at other variables to tell.
          env: { ...buildShellEnv(), YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
          maxOutputBytes: 4_000_000,
          ...(options.allowUnisolatedCommands ? { allowUnisolated: true } : {}),
        })
        if (result.timedOut || result.exitCode !== 0)
          return `\`${command.join(' ')}\` ${result.timedOut ? 'did not finish' : 'failed'} with the new version`
      }
      catch (error) {
        if (error instanceof IsolationUnavailableError)
          return 'The new version could not be installed isolated from Buddy\'s credentials'
        throw error
      }
    }
    return null
  }

  const verify = async (): Promise<UpgradeVerification> => {
    const problem = await install()
    if (problem)
      return { ran: false, passed: false, output: '', reason: problem }

    const outputs: string[] = []
    for (const dir of projectDirs(workspace, updates)) {
      const verification = await verifyChanges(dir, undefined, options)
      if (!verification.passed)
        return verification
      outputs.push(verification.output)
    }
    return { ran: true, passed: true, output: outputs.join('\n') }
  }

  return { install, verify }
}

/** Projects the updates belong to: the root, or one with a lock file of its own. */
function projectDirs(workspace: string, updates: PackageUpdate[]): string[] {
  return [...new Set(updates.map((update) => {
    const dir = join(workspace, dirname(normalizeRepositoryPath(update.file)))
    return hasLockFile(dir) ? dir : workspace
  }))]
}

const MANAGERS = ['bun', 'pnpm', 'yarn', 'npm'] as const

function hasLockFile(dir: string): boolean {
  return MANAGERS.some(manager => lockFileFor(manager, dir) !== null)
}

function managerOf(dir: string): typeof MANAGERS[number] {
  return MANAGERS.find(manager => lockFileFor(manager, dir) !== null) ?? 'bun'
}
