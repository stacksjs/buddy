import type { FileChange } from '../types'
import { Buffer } from 'node:buffer'
import { chmod } from 'node:fs/promises'
import { join, posix } from 'node:path'

export class FileChangeValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FileChangeValidationError'
  }
}

/** A change's content as the bytes to write. */
export function fileChangeBytes(file: FileChange): Buffer<ArrayBuffer> {
  return Buffer.from(file.content, file.encoding ?? 'utf8')
}

/** Write a change into a checkout, leaving the file's mode alone unless the change sets it. */
export async function writeFileChange(root: string, file: FileChange): Promise<void> {
  const path = join(root, normalizeRepositoryPath(file.path))
  await Bun.write(path, fileChangeBytes(file))
  if (file.executable !== undefined)
    await chmod(path, file.executable ? 0o755 : 0o644)
}

/**
 * Convert a user or scanner supplied path into a safe repository-relative path.
 */
export function normalizeRepositoryPath(filePath: string): string {
  if (!filePath || !/[^\s]/.test(filePath) || /[\0\r\n]/.test(filePath)) {
    throw new FileChangeValidationError(`Refusing unsafe repository path: ${JSON.stringify(filePath)}`)
  }

  const slashes = filePath.replaceAll('\\', '/')
  if (/^[a-z]:/i.test(slashes) || slashes.endsWith('/')) {
    throw new FileChangeValidationError(`Refusing unsafe repository path: ${JSON.stringify(filePath)}`)
  }

  const normalized = posix.normalize(slashes.replace(/^(?:\.\/)+/, ''))

  if (
    !normalized
    || normalized === '.'
    || normalized === '..'
    || normalized.startsWith('../')
    || posix.isAbsolute(normalized)
    || normalized.split('/').some(segment => /^(?:\.git[. ]*|git~1)$/i.test(segment))
  ) {
    throw new FileChangeValidationError(`Refusing unsafe repository path: ${JSON.stringify(filePath)}`)
  }

  return normalized
}

/**
 * An update must modify a file that already exists on the base branch. Treating
 * a missing update target as a create is how generated cache paths can leak
 * into dependency PRs.
 */
export async function assertUpdateTargetsExist(
  files: FileChange[],
  targetExists: (path: string) => boolean | Promise<boolean>,
): Promise<void> {
  for (const file of files) {
    const cleanPath = normalizeRepositoryPath(file.path)
    if (file.type === 'update' && !(await targetExists(cleanPath))) {
      throw new FileChangeValidationError(
        `Refusing to create missing update target: ${cleanPath}. Use change type "create" for intentional new files.`,
      )
    }
  }
}
