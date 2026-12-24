import type { Verification } from '../agent/stacked'
import type { FileChange, PackageUpdate } from '../types'
import { dirname, join } from 'node:path'
import { IsolationUnavailableError, runIsolated } from '../agent/sandbox'
import { verifyChanges } from '../agent/stacked'
import { buildShellEnv } from '../agent/tools/shell'
import { fileChangeBytes, normalizeRepositoryPath } from '../utils/file-changes'
import { lockFileFor } from '../utils/lock-file'
import { isPackageJson, mergeManifest } from './manifest'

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

/** Why an update of another ecosystem has not been tested. */
export const NOT_TESTABLE = 'Buddy can only install JavaScript packages to test them'

/** Whether Buddy can install an update to try it out. */
export function isTestable(update: PackageUpdate): boolean {
  return isPackageJson(update.file)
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
 * @param options.testCommand - Tests the whole repository, instead of the test
 * script of each project that is updated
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
  options: { allowUnisolatedCommands?: boolean, testCommand?: string[] } = {},
): UpgradeTrial {
  const testable = updates.filter(isTestable)

  const installPackages = async (): Promise<string | null> => {
    if (testable.length === 0)
      return NOT_TESTABLE

    for (const dir of projectDirs(workspace, testable)) {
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

  const install = async (): Promise<string | null> => {
    for (const file of manifests)
      await Bun.write(join(workspace, normalizeRepositoryPath(file.path)), fileChangeBytes(file))
    return installPackages()
  }

  const verify = async (): Promise<UpgradeVerification> => {
    // Tested with the manifests that ship: this pull request's versions, and
    // whatever else the migration needed.
    for (const file of manifests) {
      const path = join(workspace, normalizeRepositoryPath(file.path))
      const migrated = isPackageJson(file.path) ? await Bun.file(path).text().catch(() => null) : null
      await Bun.write(path, migrated === null ? fileChangeBytes(file) : mergeManifest(file.content, migrated))
    }

    const problem = await installPackages()
    if (problem)
      return { ran: false, passed: false, output: '', reason: problem }

    const outputs: string[] = []
    for (const dir of options.testCommand ? [workspace] : projectDirs(workspace, testable)) {
      const verification = await verifyChanges(dir, options.testCommand, options)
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
