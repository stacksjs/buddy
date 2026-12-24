import type { GitProvider } from './provider'
import { BranchMovedError } from './provider'

/** How often an edit is redone on top of somebody else's. */
const EDIT_ATTEMPTS = 5

/** One file to change on a branch that other people push to. */
export interface BranchFileEdit {
  branch: string
  path: string
  message: string
  /** Work out the new content from the current one, null when there is no file */
  edit: (current: string | null) => string
}

/**
 * Change one file on a branch without losing what anybody else puts there.
 *
 * When the branch moves in between, the edit is worked out again from what is
 * there now.
 *
 * @param provider - Provider to read and commit through
 * @param options - The file, and how to change it
 * @returns Whether there was anything to change
 * @throws {BranchMovedError} When the branch kept moving
 * @example
 * ```ts
 * await editFileOnBranch(provider, { branch: 'main', path: 'CHANGELOG.md', message, edit: addEntry })
 * ```
 */
export async function editFileOnBranch(
  provider: Pick<GitProvider, 'getFileContent' | 'commitChanges'>,
  options: BranchFileEdit,
): Promise<boolean> {
  const { branch, path, message, edit } = options

  for (let attempt = 1; ; attempt++) {
    const previous = await provider.getFileContent(path, branch)
    const content = edit(previous)
    if (content === previous)
      return false

    try {
      await provider.commitChanges(branch, message, [{ path, content, previous, type: previous === null ? 'create' : 'update' }], branch)
      return true
    }
    catch (error) {
      if (!(error instanceof BranchMovedError) || attempt === EDIT_ATTEMPTS)
        throw error
    }
  }
}
