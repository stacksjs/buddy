import type { Buffer } from 'node:buffer'
import { inflateRawSync } from 'node:zlib'

/** Text to keep in all, and the largest log worth unpacking to read its end. */
const MAX_LOG_CHARS = 500_000
const MAX_ENTRY_BYTES = 256 * 1024 * 1024

const LOCAL_HEADER = 0x04034B50
const DIRECTORY_ENTRY = 0x02014B50
const END_OF_DIRECTORY = 0x06054B50

/** How GitHub marks a step that failed. */
const FAILED_STEP = /##\[error\]/

/**
 * Read the logs of a workflow run out of the ZIP archive GitHub serves.
 *
 * An error is at the end of a log and in the log of the job that failed, so
 * those are what is kept when there is more than fits.
 *
 * @param archive - The archive, or plain text
 * @returns The logs, or null when the archive holds none that can be read
 */
export function readLogArchive(archive: Buffer): string | null {
  if (archive.length < 4 || (archive.readUInt32LE(0) !== LOCAL_HEADER && archive.readUInt32LE(0) !== END_OF_DIRECTORY))
    return readable(archive.toString('utf-8'))

  const entries = readEntries(archive)
  // The archive holds each job as one file, and again as a directory of steps.
  const jobs = entries.filter(entry => !entry.name.includes('/'))
  const logs = (jobs.length > 0 ? jobs : entries).filter(entry => entry.text.trim())
  const failed = logs.filter(entry => FAILED_STEP.test(entry.text))
  const relevant = failed.length > 0 ? failed : logs
  if (relevant.length === 0)
    return null

  // Smallest first, so that what short logs leave unused goes to the long ones.
  const kept = new Map<string, string>()
  let room = MAX_LOG_CHARS
  const bySize = [...relevant].sort((a, b) => a.text.length - b.text.length)
  for (const [index, { name, text }] of bySize.entries()) {
    const share = Math.floor(room / (bySize.length - index))
    const tail = text.slice(-share)
    kept.set(name, tail)
    room -= tail.length
  }
  return readable(relevant.map(({ name }) => `=== ${name} ===\n${kept.get(name)}`).join('\n'))
}

/** Drop what only a terminal understands: colours, cursor movement and other control characters. */
function readable(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1B\[[\d;?]*[A-Za-z]/g, '')
    .replace(/\r\n/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\0-\x08\v-\x1F\x7F]+/g, ' ')
}

/** Unpack every file that can be. */
function readEntries(archive: Buffer): Array<{ name: string, text: string }> {
  const end = archive.lastIndexOf(Uint8Array.of(0x50, 0x4B, 0x05, 0x06))
  if (end === -1 || end + 22 > archive.length)
    return []

  const entries: Array<{ name: string, text: string }> = []
  let position = archive.readUInt32LE(end + 16)
  while (position + 46 <= end && archive.readUInt32LE(position) === DIRECTORY_ENTRY) {
    const method = archive.readUInt16LE(position + 10)
    const compressedSize = archive.readUInt32LE(position + 20)
    const nameLength = archive.readUInt16LE(position + 28)
    const local = archive.readUInt32LE(position + 42)
    const name = archive.subarray(position + 46, position + 46 + nameLength).toString('utf-8')
    position += 46 + nameLength + archive.readUInt16LE(position + 30) + archive.readUInt16LE(position + 32)

    if (local + 30 > archive.length || archive.readUInt32LE(local) !== LOCAL_HEADER)
      continue
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28)
    const data = archive.subarray(start, start + compressedSize)

    try {
      if (method === 0)
        entries.push({ name, text: data.toString('utf-8') })
      else if (method === 8)
        entries.push({ name, text: inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }).toString('utf-8') })
    }
    catch {
      // One damaged log does not make the others unreadable.
    }
  }
  return entries
}
