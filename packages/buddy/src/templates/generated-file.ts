import fs from 'node:fs'
import path from 'node:path'

/** What {@link writeGeneratedFile} did with a file. */
export type WriteOutcome = 'written' | 'unchanged' | 'kept'

/** How to treat a file that is not as setup left it. */
export interface WriteOptions {
  /** Preset the file is generated for, remembered for the next run */
  preset: string
  /** Asked before replacing a file somebody edited (default: never replace) */
  shouldReplace?: (file: string) => boolean | Promise<boolean>
}

const HEADER = /^# buddy:generated preset=([\w-]+) checksum=(\w+).*\r?\n/

/** `uses: owner/action@ref # comment`, whose version Buddy itself keeps current. */
const ACTION_VERSION = /^([ \t]*(?:-[ \t]+)?uses:[ \t]*)([^@\s]+)@(\S+(?:[ \t]*#[^\n]*)?)$/gm

/** Checksum that an updated action version or other line endings do not change. */
function checksum(content: string): string {
  return Bun.hash(content.replace(/\r\n/g, '\n').replace(ACTION_VERSION, '$1$2').trim()).toString(36)
}

/** Whether a generated file is still as it was written. False when nobody can tell. */
function isUntouched(content: string): boolean {
  const header = HEADER.exec(content)
  return header !== null && header[2] === checksum(content.slice(header[0].length))
}

/** Keep the action versions of the file that is being replaced. */
function withActionVersionsOf(existing: string, content: string): string {
  const versions = new Map([...existing.matchAll(ACTION_VERSION)].map(([, , action, version]) => [action, version]))
  return content.replace(ACTION_VERSION, (line, prefix: string, action: string) =>
    versions.has(action) ? `${prefix}${action}@${versions.get(action)}` : line)
}

/**
 * Write a file that belongs to its owner once it is there.
 *
 * It is replaced when it is as setup wrote it, versions of actions aside. Once
 * somebody has edited it, or it comes from a Buddy that did not mark its
 * files, it takes `shouldReplace` to do so.
 *
 * @param file - Path to write
 * @param content - Newly generated content
 * @param options - Preset to record, and what to do with an edited file
 * @returns What happened to the file
 */
export async function writeGeneratedFile(file: string, content: string, options: WriteOptions): Promise<WriteOutcome> {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  const updated = existing === null ? content : withActionVersionsOf(existing, content)
  const generated = `# buddy:generated preset=${options.preset} checksum=${checksum(updated)} (setup replaces this file only while nobody has edited it)\n${updated}`

  if (existing === generated)
    return 'unchanged'
  if (existing !== null && !isUntouched(existing) && !await options.shouldReplace?.(file))
    return 'kept'

  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, generated)
  return 'written'
}

/**
 * The preset a generated file was written for.
 *
 * @param file - Path of the file
 * @param presetNames - Display name of each preset, to recognise files from a
 * Buddy that only mentioned the preset in a job summary
 * @returns The preset's key, or null when there is no telling
 */
export function presetOf(file: string, presetNames: Record<string, string>): string | null {
  if (!fs.existsSync(file))
    return null
  const content = fs.readFileSync(file, 'utf8')
  const recorded = HEADER.exec(content)?.[1]
  if (recorded)
    return Object.hasOwn(presetNames, recorded) ? recorded : null

  const [, mentioned] = /\*\*Schedule\*\*:.*\(([^()]+)\)"? >>/.exec(content) ?? []
  return Object.entries(presetNames).find(([, name]) => name === mentioned)?.[0] ?? null
}
